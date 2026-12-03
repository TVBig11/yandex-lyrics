// Формирование таймингов строк по звуку — кнопка «Тайминги» в боковой панели (настройка
// «Формирование таймингов»). Вкладка ставит трек на паузу и собирает его перемоткой (content.js;
// прямой файл копирует direct-audio.js), Whisper распознаёт слова в отдельном потоке
// (whisper-worker.js), а строки текста привязываются к словам (align.js).
// Прямой файл, если расширение не перехватило его загрузку (браузер мог взять его из кеша), фоновый
// скрипт скачивает ещё раз по тому же адресу, по которому играет аудиоэлемент.
// Готовые тайминги сохраняются под ключом wt: и подставляются в текст песни, пока его строки
// не изменились. Звук живёт только в памяти и после расчёта выбрасывается.

const WHISPER_SAMPLE_RATE = 16000; // Whisper ждёт моно 16 кГц
const WHISPER_MODEL_ID = (size) => `onnx-community/whisper-${size}_timestamped`;
// «Авто»: на видеокарте кодировщик в полной точности, декодер в 4 битах; на процессоре всё в 8 битах
const WHISPER_AUTO_DTYPES = {
  webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
  wasm: { encoder_model: 'q8', decoder_model_merged: 'q8' },
  mixed: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
};
// Среда выполнения ONNX — из расширения, а не с CDN
const WHISPER_WASM_PATHS = {
  mjs: browser.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.mjs'),
  wasm: browser.runtime.getURL('lib/ort-wasm-simd-threaded.asyncify.wasm'),
};
// Найденные строки начинаются позже, чем в известных таймингах, почти на одну и ту же величину:
// Whisper ставит начало слов с запозданием. Это медианный сдвиг по сравнению с таймингами LRCLIB
// (трек 8 минут, раздельные вычисления, fp32) — его вычитаем из всех строк
const WHISPER_SHIFT_S = { tiny: 0.86, base: 0.66, small: 0.69 };
// Собранный звук должен совпасть с треком по длительности — иначе это не тот файл
const TIMINGS_DURATION_SLACK_S = 3;
// Ход расчёта сохраняется в storage не чаще этого (панель показывает его по изменению storage)
const TIMINGS_PUBLISH_MS = 500;

let timingsJob = null; // { key, worker, reject, lastPublish } — идущий расчёт

// --- Сохранённые тайминги ---

const timingsKey = (track) => 'wt:' + songKey(track);

function sameTexts(lines, texts) {
  return lines.length === texts.length && lines.every((line, i) => (line.text || '') === texts[i]);
}

// Текст с подставленными таймингами Whisper; если строки текста другие — как был
function applyTimings(lyrics, saved) {
  if (!saved || !lyrics || lyrics.status !== 'found' || !sameTexts(lyrics.lines, saved.texts)) return lyrics;
  return {
    ...lyrics,
    synced: true,
    whisper: saved.model,
    // Пословные тайминги Яндекса к новым временам строк уже не подходят
    lines: lyrics.lines.map(({ words, ...line }, i) => ({ ...line, time: saved.times[i] })),
  };
}

async function withSavedTimings(track, lyrics) {
  if (!lyrics || lyrics.status !== 'found') return lyrics;
  const key = timingsKey(track);
  return applyTimings(lyrics, (await browser.storage.local.get(key))[key]);
}

// --- Расчёт ---

// Секунды для «Диагностики»: два знака после запятой, null для отсутствующего времени
const roundSeconds = (t) => (typeof t === 'number' && Number.isFinite(t) ? Number(t.toFixed(2)) : null);

// Времена строк из распознанных слов: сдвиг вычитаем, а строки текста без времени между
// двумя найденными получают время, равномерно распределённое между ними.
// Возвращает { times, ends } — начало строки и конец её последнего опознанного слова.
function lineTimes(lines, words, model) {
  const shift = WHISPER_SHIFT_S[model] || 0;
  const aligned = alignLyrics(lines, words);
  const times = aligned.times.map((t) => (t === null ? null : Math.max(0, t - shift)));
  const ends = aligned.ends.map((e, i) => (e === null || times[i] === null ? null : Math.max(times[i], e - shift)));
  let prev = -1;
  times.forEach((t, i) => {
    if (t === null) return;
    const between = [];
    for (let k = prev + 1; k < i; k++) if (lines[k].text) between.push(k);
    if (prev >= 0) {
      between.forEach((k, n) => {
        times[k] = times[prev] + ((t - times[prev]) * (n + 1)) / (between.length + 1);
      });
    }
    prev = i;
  });
  const rounded = times.map((t, i) => (lines[i].text && t !== null ? Number(t.toFixed(2)) : null));
  // Своих опознанных слов у строки не было — тянем её до начала следующей размеченной строки,
  // а последнюю — до конца последнего распознанного слова (если концы слов вообще известны)
  const wordEnds = words.map((w) => w.end).filter((e) => typeof e === 'number');
  const lastWordEnd = wordEnds.length ? Math.max(...wordEnds) - shift : null;
  const endsOut = ends.map((e, i) => {
    if (rounded[i] === null) return null;
    if (e !== null) return Number(Math.max(rounded[i], e).toFixed(2));
    const end = rounded.slice(i + 1).find((t) => t !== null) ?? lastWordEnd;
    return end === null ? null : Number(Math.max(rounded[i], end).toFixed(2));
  });
  return { times: rounded, ends: endsOut };
}

// Прямой файл трека: перехваченный целиком (только Firefox) или скачанный заново
// по адресу аудиоэлемента (так работает Chrome — там перехвата тел ответов нет)
async function directTrackBytes(src, step) {
  if (typeof directAudio === 'function') {
    const intercepted = directAudio(src, true);
    if (intercepted.bytes) return intercepted.bytes;
  }
  step('Скачиваю файл трека…');
  let response;
  try {
    response = await fetch(src, { credentials: 'include' });
  } catch (e) {
    throw new Error('не удалось скачать файл трека: ' + e.message);
  }
  if (!response.ok) throw new Error(`не удалось скачать файл трека: сервер ответил ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Для «Диагностики»: что именно скачалось — размер, тип, диапазон и первые байты
  const head = Array.from(bytes.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
  step(`Скачано ${(bytes.length / 1048576).toFixed(2)} МБ, тип ${response.headers.get('content-type') || '—'}`
    + `, диапазон ${response.headers.get('content-range') || 'нет'}, начало ${head || '—'}`);
  return bytes;
}

// Язык песни для Whisper. Если в настройках «определить», берём его из текста: сам Whisper
// определяет язык по каждому окну и на музыке ошибается — пишет латиницей или зацикливается
function timingsLanguage(lyrics, translation) {
  if (settings.whisperLanguage) return settings.whisperLanguage;
  if (isRussianText(lyrics.lines)) return 'ru';
  // Перевод сообщает код ISO 639-1 — Whisper понимает такие же
  const code = String(translation && translation.language || '').trim().toLowerCase();
  return /^[a-z]{2}$/.test(code) ? code : undefined;
}

// Расшифровка сразу в 16 кГц (decodeAudioData пересчитывает частоту под контекст) и сведение в моно
async function decodeTimingsPcm(bytes) {
  const ctx = new OfflineAudioContext(1, 1, WHISPER_SAMPLE_RATE);
  const audio = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const pcm = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c);
    for (let i = 0; i < data.length; i++) pcm[i] += data[i] / audio.numberOfChannels;
  }
  return pcm;
}

// Запрос к потоку распознавания; onMessage получает промежуточные сообщения (ход загрузки, окна)
function whisperCall(job, msg, expect, onMessage, transfer = []) {
  return new Promise((resolve, reject) => {
    job.reject = reject;
    job.worker.onmessage = (event) => {
      const m = event.data;
      if (m.type === 'error') {
        const gpu = m.gpuErrors && m.gpuErrors.length ? '; видеокарта: ' + m.gpuErrors.join('; ') : '';
        reject(new Error(m.message + gpu));
      } else if (m.type === expect) resolve(m);
      else onMessage(m);
    };
    job.worker.onerror = (event) => {
      event.preventDefault();
      reject(new Error('поток распознавания упал: ' + (event.message || 'без сообщения')));
    };
    job.worker.postMessage(msg, transfer);
  });
}

// Состояние расчёта для панели: { status: 'running' | 'done' | 'error', text }.
// У готового расчёта добавляется подробная расшифровка строк и слов — она видна в «Диагностике».
function setTimingsState(key, status, text, force = true, details = null) {
  if (!current || trackKey(current.track) !== key) return;
  const job = timingsJob && timingsJob.key === key ? timingsJob : null;
  if (!force && job && Date.now() - job.lastPublish < TIMINGS_PUBLISH_MS) return;
  if (job) job.lastPublish = Date.now();
  current.timings = details ? { status, text, ...details } : { status, text };
  publish();
}

// Uint8Array → base64: Chrome передаёт сообщения через JSON, типизированные массивы так не ходят
function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Расчёт: расшифровка звука и распознавание слов. В Firefox всё идёт здесь, в фоновом скрипте;
// в Chrome — в offscreen-документе: в service worker нет WebAudio, и его могут усыпить
// посреди распознавания.
async function runWhisper(job, opts) {
  if (PLATFORM.offscreen) return offscreenWhisper(job, opts);
  return localWhisper(job, opts);
}

async function localWhisper(job, opts) {
  const { step, alive } = opts;
  step('Расшифровываю звук…');
  const pcm = await decodeTimingsPcm(opts.bytes);
  const seconds = pcm.length / WHISPER_SAMPLE_RATE;
  if (opts.trackSeconds && Math.abs(seconds - opts.trackSeconds) > TIMINGS_DURATION_SLACK_S) {
    throw new Error(`собранный звук длится ${Math.round(seconds)} с, а трек — ${opts.trackSeconds} с`);
  }
  if (!alive()) return null;

  step('Загружаю модель Whisper…');
  job.worker = new Worker(browser.runtime.getURL('whisper/whisper-worker.js'), { type: 'module' });
  const files = new Map();
  await whisperCall(job, {
    type: 'load',
    model: WHISPER_MODEL_ID(opts.model),
    device: opts.device,
    dtype: opts.precision === 'auto' ? WHISPER_AUTO_DTYPES[opts.device]
      : { encoder_model: opts.precision, decoder_model_merged: opts.precision },
    wasmPaths: WHISPER_WASM_PATHS,
    bufferCache: opts.bufferCache,
  }, 'loaded', (m) => {
    const data = m.data;
    if (m.type !== 'progress' || data.status !== 'progress' || !data.total) return;
    files.set(data.file, { loaded: data.loaded, total: data.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    step(`Загружаю модель Whisper: ${Math.round(loaded / 1048576)} из ${Math.round(total / 1048576)} МБ`, false);
  });
  if (!alive()) return null;

  step(`Распознаю слова (${opts.languageNote}): первое окно (30 с)…`);
  const done = await whisperCall(job, { type: 'transcribe', pcm, language: opts.language },
    'done', (m) => {
      if (m.type === 'window') step(`Распознаю слова (${opts.languageNote}): готово окон ${m.index + 1} из ${m.total}`);
    }, [pcm.buffer]);
  return { words: done.words };
}

// Трек переключили или вкладку закрыли — расчёт больше не нужен
function cancelTimings() {
  if (PLATFORM.offscreen) browser.runtime.sendMessage({ type: 'offscreen-cancel' }).catch(() => {});
  if (!timingsJob) return;
  const job = timingsJob;
  timingsJob = null;
  if (job.worker) job.worker.terminate();
  if (job.reject) job.reject(new Error('трек переключили'));
}

async function makeTimings() {
  if (!settings.whisperTimings || timingsJob || !current || !current.track) return;
  const track = current.track;
  const key = trackKey(track);
  const tabId = current.tabId;
  const job = { key, worker: null, reject: null, lastPublish: 0 };
  timingsJob = job;
  const alive = () => timingsJob === job && current && trackKey(current.track) === key;
  // Последние шаги держим в памяти: если расчёт сорвётся, по ним видно, на чём именно
  const steps = [];
  const step = (text, force = true) => {
    steps.push(text);
    if (steps.length > 4) steps.shift();
    setTimingsState(key, 'running', text, force);
  };
  const model = settings.whisperModel;
  const device = settings.whisperDevice;
  try {
    const lyrics = current.lyrics;
    if (!lyrics || lyrics.status !== 'found' || !lyrics.lines.some((line) => line.text)) {
      throw new Error('у трека нет текста, к которому можно привязать тайминги');
    }
    const texts = lyrics.lines.map((line) => line.text || '');
    forgetHold();

    step('Ставлю трек на паузу и собираю звук…');
    // id трека: запомненный из перехвата или сохранённый вместе с текстом Яндекса
    const yandexId = current.yandexTrackId
      || (lyrics.source === YANDEX_SOURCE && lyrics.sourceId ? lyrics.sourceId : undefined);
    const collected = await browser.tabs.sendMessage(tabId, {
      type: 'timings-collect',
      trackId: yandexId,
    });
    if (!collected) throw new Error('вкладка Яндекс Музыки не ответила');
    if (!collected.ok) throw new Error(collected.error);
    if (!alive()) return;
    let bytes = collected.bytes;
    let bytesBase64 = collected.bytesBase64;
    if (collected.info) step(collected.info);
    if (collected.mode === 'direct' && !bytesBase64) bytes = await directTrackBytes(collected.src, step);
    // Chrome передаёт сообщения через JSON, поэтому в offscreen-документ байты идут строкой
    if (PLATFORM.offscreen && bytes && !bytesBase64) bytesBase64 = bytesToBase64(bytes);
    if (!alive()) return;

    const language = timingsLanguage(lyrics, current.translation);
    const languageNote = `язык: ${language || 'определял Whisper'}`;
    const done = await runWhisper(job, {
      bytes,
      bytesBase64,
      model,
      device,
      precision: settings.whisperPrecision,
      bufferCache: settings.whisperBufferCache,
      language,
      languageNote,
      step,
      alive,
      trackSeconds: track.duration,
    });
    bytes = null;
    if (!done || !alive()) return;

    // Пока шло распознавание, текст мог смениться (например, пришёл текст Яндекса)
    const now = current.lyrics;
    if (!now || now.status !== 'found' || !sameTexts(now.lines, texts)) {
      throw new Error('текст песни сменился во время расчёта — нажмите «Тайминги» ещё раз');
    }
    const { times, ends } = lineTimes(now.lines, done.words, model);
    const timed = times.filter((t) => t !== null).length;
    if (!timed) throw new Error(`Whisper не опознал в треке слов текста (распознано слов: ${done.words.length}, ${languageNote})`);
    const saved = { texts, times, model, device, precision: settings.whisperPrecision, language, createdAt: Date.now() };
    await browser.storage.local.set({ [timingsKey(track)]: saved });
    if (!alive()) return;
    current.lyrics = applyTimings(now, saved);
    // Подробности для «Диагностики»: время каждой строки и все распознанные слова
    const details = {
      model,
      device,
      precision: settings.whisperPrecision,
      language: language || null,
      // Откуда взялся звук: ключ сразу или после перезапуска, режим сбора
      collect: collected.info || null,
      mode: collected.mode || null,
      lines: now.lines
        .map((line, i) => ({ n: i + 1, start: roundSeconds(times[i]), end: roundSeconds(ends[i]), text: line.text }))
        .filter((entry) => entry.text),
      words: done.words.map((w) => ({ start: roundSeconds(w.start), end: roundSeconds(w.end), text: w.text })),
    };
    setTimingsState(key, 'done',
      `Тайминги рассчитаны: строк ${timed} из ${texts.filter(Boolean).length} (${languageNote})`, true, details);
    browser.tabs.sendMessage(tabId, { type: 'timings-play' }).catch(() => {});
  } catch (e) {
    if (timingsJob === job) {
      const trace = steps.slice(-3).join(' → ');
      setTimingsState(key, 'error', 'Тайминги не рассчитаны: ' + String((e && e.message) || e)
        + (trace ? ` [${trace}]` : ''));
    }
    console.error(e);
  } finally {
    // Модель и её память видеокарты отпускаем: в следующий раз она загрузится из кеша браузера
    if (job.worker) job.worker.terminate();
    if (timingsJob === job) timingsJob = null;
  }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'make-timings') makeTimings();
  else if (msg.type === 'timings-progress') {
    if (timingsJob && current && sender.tab && sender.tab.id === current.tabId) {
      setTimingsState(timingsJob.key, 'running', msg.text, false);
    }
  }
});
