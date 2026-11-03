// Отладочная страница: распознаёт звук текущего трека моделью Whisper (transformers.js,
// локальная копия в lib/) и сопоставляет слова с найденным текстом (align.js).
// Само распознавание идёт в отдельном потоке (whisper-worker.js) окнами по 30 секунд —
// страница не замирает, слова появляются по мере готовности окон.
// Звук приходит из памяти расширения: собранный перемоткой (content.js) или прямой файл
// (direct-audio.js). Модель скачивается с Hugging Face и хранится в кеше браузера.

const $ = (id) => document.getElementById(id);

const SAMPLE_RATE = 16000; // Whisper ждёт моно 16 кГц
const MODEL_ID = (size) => `onnx-community/whisper-${size}_timestamped`;
// «Авто»: на видеокарте кодировщик в полной точности, декодер в 4 битах; на процессоре всё в 8 битах.
// Остальные варианты — одна точность для обеих частей модели (для поиска того, что работает на WebGPU).
const AUTO_DTYPES = {
  webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
  wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  mixed: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
};

function dtypeFor(device, precision) {
  if (precision === 'auto') return AUTO_DTYPES[device];
  return { encoder_model: precision, decoder_model_merged: precision };
}
// Среда выполнения ONNX — из расширения, а не с CDN
const WASM_PATHS = {
  mjs: browser.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.mjs'),
  wasm: browser.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.wasm'),
};

let webgpu = false;
let gpuLimits = null; // пределы видеокарты из потока распознавания — для отчёта
let gpuAdapter = '';  // что за видеокарта — тоже для отчёта
let nowPlaying = null;
let lastReport = null;

// --- Поток распознавания ---

let worker = null;
let pending = null;        // { expect, resolve, reject } — ждём ответа потока
let onProgress = () => {};
let onWindow = () => {};

function getWorker() {
  if (worker) return worker;
  worker = new Worker('whisper-worker.js', { type: 'module' });
  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === 'progress') onProgress(msg.data);
    else if (msg.type === 'window') onWindow(msg);
    if (!pending) return;
    if (msg.type === 'error') {
      const error = new Error(`${msg.message} (этап: ${msg.stage})`);
      if (msg.gpuErrors && msg.gpuErrors.length) error.gpuErrors = msg.gpuErrors;
      pending.reject(error);
      pending = null;
    } else if (msg.type === pending.expect) {
      pending.resolve(msg);
      pending = null;
    }
  };
  // Поток не запустился (например, не загрузилась библиотека)
  worker.onerror = (event) => {
    event.preventDefault();
    const where = event.filename ? ` (${event.filename.split('/').pop()}:${event.lineno})` : '';
    if (pending) pending.reject(new Error('поток распознавания упал: ' + (event.message || 'без сообщения') + where));
    pending = null;
  };
  return worker;
}

function call(msg, expect, transfer = []) {
  return new Promise((resolve, reject) => {
    pending = { expect, resolve, reject };
    getWorker().postMessage(msg, transfer);
  });
}

function stopWorker() {
  if (worker) worker.terminate();
  worker = null;
  if (pending) pending.reject(new Error('остановлено'));
  pending = null;
}

// --- Страница ---

let statusText = '';
let runStarted = 0;
let timer = 0;

const clock = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function status(text) {
  statusText = text;
  $('status').textContent = (runStarted ? `[${clock(Date.now() - runStarted)}] ` : '') + text;
}

function showTrack() {
  const track = nowPlaying && nowPlaying.track;
  $('track').textContent = track ? `Трек: ${track.artist} — ${track.title} (${track.duration ?? '?'} с)` : 'Трек: ничего не играет';
  const lyrics = nowPlaying && nowPlaying.lyrics;
  if (!lyrics || lyrics.status !== 'found') {
    $('lyrics-info').textContent = 'Текста нет — распознанные слова не с чем сопоставить.';
    return;
  }
  $('lyrics-info').textContent = `Текст: ${lyrics.source}, строк ${lyrics.lines.length}`
    + (lyrics.synced ? ' · есть тайминги — будет сравнение с ними' : ' · без таймингов');
  // Язык по умолчанию — язык оригинала, который определил перевод
  const tr = nowPlaying.translation;
  const lang = tr && tr.language ? tr.language : tr && tr.status === 'skip' ? 'ru' : '';
  if (lang && [...$('language').options].some((o) => o.value === lang)) $('language').value = lang;
}

// Весь звук трека в виде файла (байты AAC/MP4)
async function trackBytes() {
  const res = await browser.tabs.sendMessage(nowPlaying.tabId, { type: 'get-track-audio' });
  if (!res) throw new Error('вкладка Яндекс Музыки не ответила');
  if (res.error) throw new Error(res.error);
  if (res.mode === 'direct') {
    const direct = await browser.runtime.sendMessage({ type: 'get-direct-audio', src: res.src });
    if (!direct || direct.error) throw new Error(direct ? direct.error : 'фоновый скрипт не ответил');
    return { mode: 'прямой файл', bytes: direct.bytes };
  }
  return { mode: 'MediaSource', bytes: res.bytes };
}

// Расшифровка сразу в 16 кГц (decodeAudioData пересчитывает частоту под контекст) и сведение в моно.
// Результат — свой массив: его буфер передаётся в поток распознавания.
async function decodePcm(bytes) {
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const audio = await ctx.decodeAudioData(copy);
  const pcm = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c);
    for (let i = 0; i < data.length; i++) pcm[i] += data[i] / audio.numberOfChannels;
  }
  return pcm;
}

// Ход загрузки модели: суммируем по всем файлам
function progressTracker() {
  const files = new Map();
  const bar = $('progress');
  return (data) => {
    if (data.status !== 'progress' || !data.total) return;
    bar.hidden = false;
    files.set(data.file, { loaded: data.loaded, total: data.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    bar.value = Math.round((loaded / total) * 100);
    status(`Загружаю модель: ${(loaded / 1048576).toFixed(0)} из ${(total / 1048576).toFixed(0)} МБ (файлов ${files.size})`);
  };
}

const fmt = (t) => (t === null || t === undefined ? '—' : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`);

function renderLines(lines, times) {
  const table = $('lines');
  table.replaceChildren();
  const header = table.insertRow();
  for (const title of ['Найдено', 'Известно', 'Ошибка', 'Строка']) header.insertCell().textContent = title;
  lines.forEach((line, i) => {
    if (!line.text) return;
    const row = table.insertRow();
    row.insertCell().textContent = fmt(times[i]);
    row.insertCell().textContent = fmt(line.time);
    const err = row.insertCell();
    if (typeof line.time === 'number' && times[i] !== null) {
      const e = Math.abs(times[i] - line.time);
      err.textContent = e.toFixed(1) + ' с';
      err.className = 'err ' + (e <= 1 ? 'ok' : 'bad');
    }
    row.insertCell().textContent = line.text;
    for (const cell of [...row.cells].slice(0, 3)) cell.classList.add('time');
  });
}

function appendWords(words) {
  const box = $('words');
  for (const w of words) {
    const span = document.createElement('span');
    span.append(w.text + ' ');
    const time = document.createElement('small');
    time.textContent = w.start.toFixed(1);
    span.append(time);
    box.append(span);
  }
}

// Сопоставление со строками текста по уже распознанным словам
function alignNow(report, words, audioSeconds) {
  const lyrics = nowPlaying.lyrics;
  if (!lyrics || lyrics.status !== 'found' || !lyrics.lines.length) return;
  // Если распознана только часть трека, сравниваем лишь строки этой части
  const lines = lyrics.lines.map((l) => ({ ...l, time: typeof l.time === 'number' && l.time > audioSeconds ? null : l.time }));
  const result = alignLyrics(lyrics.lines, words);
  // Считаем только строки распознанного отрезка (если по таймингам текста его границы известны)
  const inPart = (l, i) => l.text && (!lyrics.synced || typeof lines[i].time === 'number');
  const sum = (field) => result.perLine.reduce((a, x, i) => a + (inPart(lyrics.lines[i], i) ? x[field] : 0), 0);
  report.alignment = {
    lyricsSource: lyrics.source + (lyrics.synced ? ', с таймингами' : ''),
    linesWithText: lyrics.lines.filter(inPart).length,
    linesTimed: result.times.filter((x, i) => x !== null && inPart(lyrics.lines[i], i)).length,
    matchedWords: `${sum('matched')} из ${sum('total')}`,
  };
  if (lyrics.synced) report.compareWithKnown = alignCompare(lines, result.times);
  renderLines(lyrics.lines, result.times);
}

async function run() {
  $('run').disabled = true;
  $('stop').disabled = false;
  $('copy').disabled = true;
  $('words').replaceChildren();
  $('lines').replaceChildren();
  runStarted = Date.now();
  timer = setInterval(() => status(statusText), 1000);
  const report = { started: new Date().toLocaleString() };
  lastReport = report;
  try {
    nowPlaying = (await browser.storage.local.get('nowPlaying')).nowPlaying;
    showTrack();
    if (!nowPlaying || !nowPlaying.track) throw new Error('ничего не играет');
    const size = $('model').value;
    const device = $('device').value === 'auto' ? (webgpu ? 'webgpu' : 'wasm') : $('device').value;
    const language = $('language').value || undefined;
    const limit = Number($('length').value);
    const dtype = dtypeFor(device, $('precision').value);
    Object.assign(report, {
      track: `${nowPlaying.track.artist} — ${nowPlaying.track.title}`,
      model: MODEL_ID(size),
      device,
      dtype,
      ...(device !== 'wasm' && gpuAdapter ? { gpuAdapter } : {}),
      ...(device !== 'wasm' && gpuLimits ? { gpuLimits } : {}),
      ...(device === 'webgpu' ? { bufferCache: $('buffer-cache').value || 'по умолчанию' } : {}),
      language: language || 'определить',
    });

    status('Получаю звук трека…');
    const { mode, bytes } = await trackBytes();
    report.audioMode = mode;
    report.audioFile = (bytes.length / 1048576).toFixed(2) + ' МБ';

    status('Расшифровываю звук…');
    let t = performance.now();
    let pcm = await decodePcm(bytes);
    report.decodeMs = Math.round(performance.now() - t);
    report.trackSeconds = Number((pcm.length / SAMPLE_RATE).toFixed(1));
    if (limit && pcm.length > limit * SAMPLE_RATE) pcm = pcm.slice(0, limit * SAMPLE_RATE);
    report.audioSeconds = Number((pcm.length / SAMPLE_RATE).toFixed(1));

    status('Загружаю модель…');
    onProgress = progressTracker();
    const loaded = await call({ type: 'load', model: MODEL_ID(size), device, dtype, wasmPaths: WASM_PATHS,
      bufferCache: $('buffer-cache').value }, 'loaded');
    report.loadMs = loaded.ms;
    $('progress').hidden = true;

    const words = [];
    report.windowsMs = [];
    onWindow = (msg) => {
      words.push(...msg.words);
      report.windowsMs.push(msg.ms);
      appendWords(msg.words);
      alignNow(report, words, report.audioSeconds);
      const avg = report.windowsMs.reduce((a, b) => a + b, 0) / report.windowsMs.length;
      const left = msg.total - msg.index - 1;
      status(`Распознаю: окно ${msg.index + 1} из ${msg.total} готово за ${(msg.ms / 1000).toFixed(1)} с`
        + (left ? `, осталось около ${clock(avg * left)}` : '') + ` · слов ${words.length}`);
    };
    status(`Распознаю ${report.audioSeconds} с звука: первое окно (30 с)…`);
    const done = await call({ type: 'transcribe', pcm, language }, 'done', [pcm.buffer]);
    report.transcribeMs = done.ms;
    report.realtimeFactor = Number((done.ms / 1000 / report.audioSeconds).toFixed(2));
    report.words = done.words.length;
    alignNow(report, done.words, report.audioSeconds);
    status(`Готово: ${report.words} слов за ${clock(done.ms)}.`);
  } catch (e) {
    report.error = String(e && e.message || e);
    if (e && e.gpuErrors) report.gpuErrors = e.gpuErrors;
    status('Ошибка: ' + report.error);
    // После сбоя (особенно WebGPU) поток может остаться в негодном состоянии — начнём с чистого
    stopWorker();
    $('progress').hidden = true;
    console.error(e);
  }
  clearInterval(timer);
  runStarted = 0;
  status(statusText);
  $('report').textContent = JSON.stringify(report, null, 2);
  $('run').disabled = false;
  $('stop').disabled = true;
  $('copy').disabled = false;
}

$('run').addEventListener('click', run);
// Поток останавливается вместе с моделью; в следующий раз она загрузится из кеша
$('stop').addEventListener('click', stopWorker);
// В отчёте нет ни распознанных слов, ни строк текста — только числа
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(lastReport, null, 2));
    $('copy').textContent = 'Скопировано ✓';
  } catch {
    $('copy').textContent = 'Не удалось скопировать';
  }
  setTimeout(() => { $('copy').textContent = 'Скопировать отчёт'; }, 1500);
});

// WebGPU проверяем там, где он нужен, — в потоке распознавания
call({ type: 'probe' }, 'probe')
  .then((res) => {
    webgpu = res.webgpu;
    gpuLimits = res.limits || null;
    // Firefox ради защиты от слежки может не называть видеокарту — тогда так и пишем
    gpuAdapter = res.webgpu ? res.info || 'браузер не сообщает' : '';
    status(`WebGPU в потоке распознавания: ${res.webgpu ? 'есть' : 'нет'}${res.info ? ' (' + res.info + ')' : ''}.`
      + (res.webgpu ? '' : ' Будет использован процессор (WASM), это заметно медленнее.'));
  })
  .catch((e) => status('Поток распознавания не запустился: ' + e.message));
browser.storage.local.get('nowPlaying').then((data) => {
  nowPlaying = data.nowPlaying;
  showTrack();
});
