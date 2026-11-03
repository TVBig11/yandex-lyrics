// Разведка для таймингов по звуку: файлы треков с strm.yandex.net. Их запрашивает либо сам
// аудиоэлемент (плеер дал ему прямую ссылку — тогда браузер обычно скачивает файл целиком, даже
// на паузе), либо скрипт плеера частями для MediaSource (около 20 секунд вперёд).
// Расширение не скачивает файл повторно, а копирует ответ сервера по ходу передачи
// (webRequest.filterResponseData) и отдаёт его плееру без изменений.
// Копии живут только в памяти фонового скрипта; на диск ничего не пишется.

const DIRECT_AUDIO_URLS = ['*://*.strm.yandex.net/*'];
const DIRECT_FILES_KEPT = 3; // столько последних файлов держим в памяти
const DIRECT_DECODE_RATE = 44100;

// Части одного файла приходят с разными адресами (и даже с разных серверов), поэтому файл
// узнаём по полному размеру из Content-Range: у двух разных треков он почти не совпадает.
// Ключ файла → { key, hosts, shapes, types, total, contentType, pieces: [{ start, bytes }], … }
const directFiles = new Map();
// Адрес запроса → ключ файла — чтобы найти файл по адресу из аудиоэлемента
const directUrls = new Map();
// Ответы, по которым ещё идут данные: requestId → { url, type, file, start, chunks, length }
const directRequests = new Map();
let directDecodeTest = null;

const addUnique = (list, value, limit) => {
  if (value && !list.includes(value) && list.length < limit) list.push(value);
};

// «Скелет» адреса для диагностики: длинные и похожие на ключи части заменены их длиной,
// значения параметров — тоже. Подписи и ключи в диагностику не попадают.
function urlShape(url) {
  try {
    const u = new URL(url);
    const mask = (part) => (part.length > 10 || /\d{4,}|[0-9a-f]{8,}/i.test(part) ? `<${part.length}>` : part);
    const path = u.pathname.split('/').map(mask).join('/');
    const query = [...u.searchParams.keys()].map((k) => `${k}=<${u.searchParams.get(k).length}>`).join('&');
    return path + (query ? '?' + query : '');
  } catch {
    return '?';
  }
}

function directFile(url, total) {
  const key = total ? 'size:' + total : 'url:' + url;
  let file = directFiles.get(key);
  if (!file) {
    file = {
      key, hosts: [], shapes: [], types: [], total: total || 0, contentType: '',
      pieces: [], requests: 0, statuses: [], errors: 0, lastAt: Date.now(),
    };
    directFiles.set(key, file);
    // Старые файлы выбрасываем
    while (directFiles.size > DIRECT_FILES_KEPT) {
      const oldest = directFiles.keys().next().value;
      directFiles.delete(oldest);
      for (const [u, k] of directUrls) if (k === oldest) directUrls.delete(u);
    }
  }
  directUrls.set(url, key);
  let host = '';
  try { host = new URL(url).host; } catch {}
  addUnique(file.hosts, host, 4);
  addUnique(file.shapes, urlShape(url), 3);
  return file;
}

// Ответы, по которым данные этого файла ещё идут: браузер может долго держать загрузку
// открытой (особенно на паузе), а её куски уже пригодны
function activeRequests(file) {
  return [...directRequests.values()].filter((state) => state.file === file && state.length);
}

// Сколько байт файла покрыто скачанными кусками (куски могут перекрываться)
function coveredBytes(file) {
  const ranges = [
    ...file.pieces.map((p) => [p.start, p.start + p.bytes.length]),
    ...activeRequests(file).map((state) => [state.start, state.start + state.length]),
  ].sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let reach = 0;
  for (const [start, end] of ranges) {
    if (end <= reach) continue;
    covered += end - Math.max(start, reach);
    reach = end;
  }
  return covered;
}

// Склеивает куски в один массив по их смещениям; null, если файл скачан не целиком
function assembleFile(file) {
  if (!file.total || coveredBytes(file) < file.total) return null;
  const bytes = new Uint8Array(file.total);
  for (const piece of file.pieces) bytes.set(piece.bytes.subarray(0, file.total - piece.start), piece.start);
  for (const state of activeRequests(file)) {
    let offset = state.start;
    for (const chunk of state.chunks) {
      if (offset >= file.total) break;
      bytes.set(chunk.subarray(0, file.total - offset), offset);
      offset += chunk.length;
    }
  }
  return bytes;
}

function directSummary(file) {
  const covered = coveredBytes(file);
  return {
    hosts: file.hosts,
    // Кто запрашивал: media — сам аудиоэлемент (прямой файл), xmlhttprequest — скрипт плеера
    types: file.types,
    urlShapes: file.shapes,
    contentType: file.contentType,
    statuses: file.statuses,
    requests: file.requests,
    errors: file.errors,
    total: file.total ? (file.total / 1048576).toFixed(2) + ' МБ' : '?',
    covered: file.total ? Math.round((covered / file.total) * 100) + '%' : (covered / 1048576).toFixed(2) + ' МБ',
  };
}

function publishDirectDebug() {
  if (!current) return;
  current.directDebug = {
    files: [...directFiles.values()].reverse().map(directSummary),
    decodeTest: directDecodeTest,
  };
  publish();
}

// Смещение начала ответа: из Content-Range для 206, иначе 0
function parseRange(headers) {
  const get = (name) => {
    const h = headers.find((x) => x.name.toLowerCase() === name);
    return h ? h.value : '';
  };
  const range = get('content-range').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  return {
    start: range ? Number(range[1]) : 0,
    total: range && range[3] !== '*' ? Number(range[3]) : Number(get('content-length')) || 0,
    contentType: get('content-type'),
  };
}

browser.webRequest.onBeforeRequest.addListener((details) => {
  // Свои загрузки (whisper/timings.js) не копируем: их байты и так у расширения
  if (details.method !== 'GET' || String(details.originUrl || '').startsWith('moz-extension:')) return;
  const url = details.url.split('#')[0];
  const filter = browser.webRequest.filterResponseData(details.requestId);
  const state = { url, type: details.type, file: null, start: 0, chunks: [], length: 0 };
  directRequests.set(details.requestId, state);

  const finish = () => {
    directRequests.delete(details.requestId);
    if (!state.file || !state.length) return;
    const bytes = new Uint8Array(state.length);
    let offset = 0;
    for (const chunk of state.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    state.file.pieces.push({ start: state.start, bytes });
    state.file.lastAt = Date.now();
    publishDirectDebug();
  };

  filter.ondata = (event) => {
    filter.write(event.data);
    state.chunks.push(new Uint8Array(event.data));
    state.length += event.data.byteLength;
  };
  filter.onstop = () => {
    filter.close();
    finish();
  };
  // Плеер может оборвать загрузку (перемотка, смена трека) — сохраняем то, что успело прийти
  filter.onerror = () => {
    if (state.file) state.file.errors++;
    finish();
  };
}, { urls: DIRECT_AUDIO_URLS }, ['blocking']);

browser.webRequest.onHeadersReceived.addListener((details) => {
  const state = directRequests.get(details.requestId);
  if (!state) return;
  const info = parseRange(details.responseHeaders || []);
  const file = directFile(state.url, info.total);
  file.requests++;
  addUnique(file.types, state.type, 4);
  if (!file.statuses.includes(details.statusCode)) file.statuses.push(details.statusCode);
  if (info.contentType) file.contentType = info.contentType;
  state.file = file;
  state.start = info.start;
}, { urls: DIRECT_AUDIO_URLS }, ['responseHeaders']);

// Файл, который сейчас играет: по адресу из аудиоэлемента, иначе последний скачанный
// Адрес аудиоэлемента может отличаться от адреса запроса параметрами — тогда сравниваем путь,
// а если и он не совпал (и не нужно точное совпадение), берём последний файл, который запрашивал
// сам аудиоэлемент
function findDirectFile(src, exact = false) {
  const key = src && directUrls.get(src);
  if (key && directFiles.has(key)) return directFiles.get(key);
  const path = (url) => {
    try { return new URL(url).pathname; } catch { return null; }
  };
  const srcPath = path(src);
  for (const [url, k] of directUrls) {
    if (srcPath && path(url) === srcPath && directFiles.has(k)) return directFiles.get(k);
  }
  if (exact) return null;
  let latest = null;
  for (const file of directFiles.values()) {
    if (file.types.includes('media') && (!latest || file.lastAt > latest.lastAt)) latest = file;
  }
  return latest;
}

async function runDirectDecodeTest(src) {
  const file = findDirectFile(src);
  if (!file) {
    directDecodeTest = { ok: false, error: 'файл трека не перехвачен (возможно, браузер взял его из своего кеша)' };
  } else {
    const bytes = assembleFile(file);
    const summary = directSummary(file);
    const matched = Boolean(src && directUrls.get(src) === file.key);  // точное совпадение адреса
    if (!bytes) {
      directDecodeTest = { ok: false, matched, ...summary, error: 'файл скачан не целиком' };
    } else {
      const size = (bytes.length / 1048576).toFixed(2) + ' МБ';
      const started = performance.now();
      try {
        const ctx = new OfflineAudioContext(1, 1, DIRECT_DECODE_RATE);
        const audio = await ctx.decodeAudioData(bytes.buffer);
        const data = audio.getChannelData(0);
        const step = Math.max(1, Math.floor(data.length / 20000));
        let sum = 0;
        let n = 0;
        for (let i = 0; i < data.length; i += step, n++) sum += data[i] * data[i];
        directDecodeTest = {
          ok: true,
          matched,
          input: size,
          contentType: file.contentType,
          decodedSeconds: Number(audio.duration.toFixed(1)),
          sampleRate: audio.sampleRate,
          channels: audio.numberOfChannels,
          rms: Number(Math.sqrt(sum / Math.max(1, n)).toFixed(4)),
          tookMs: Math.round(performance.now() - started),
        };
      } catch (e) {
        directDecodeTest = {
          ok: false,
          matched,
          input: size,
          contentType: file.contentType,
          error: String((e && e.name ? e.name + ': ' : '') + (e && e.message || e)),
          tookMs: Math.round(performance.now() - started),
        };
      }
    }
  }
  publishDirectDebug();
  return directDecodeTest;
}

// Весь файл трека для страницы проверки Whisper и для таймингов (whisper/timings.js, exact —
// только файл с тем же адресом: последний попавшийся может оказаться другим треком)
function directAudio(src, exact = false) {
  const file = findDirectFile(src, exact);
  if (!file) return { error: 'файл трека не перехвачен (возможно, браузер взял его из своего кеша)' };
  const bytes = assembleFile(file);
  if (!bytes) return { error: 'файл скачан не целиком: ' + directSummary(file).covered };
  return { bytes };
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'direct-decode-test') return runDirectDecodeTest(msg.src);
  if (msg.type === 'get-direct-audio') return Promise.resolve(directAudio(msg.src));
});
