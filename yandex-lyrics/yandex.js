// Тексты с таймингами из самой Яндекс Музыки.
// Плеер загружает текст, только когда открыт режим «Текст» (кнопка «Включить текстомузыку»):
// сначала запрос api.music.yandex.ru/tracks/<id>/lyrics?format=LRC, в ответе — ссылка
// downloadUrl на файл LRC в хранилище. Сами эти запросы расширение не делает (в них подпись
// плеера), а читает ответы, которые плеер получает: webRequest.filterResponseData копирует их
// по ходу передачи и отдаёт плееру без изменений.
// Чтобы плеер загрузил текст, content.js ненадолго и по возможности незаметно открывает «Текст».

const YANDEX_API_URLS = ['ru', 'com', 'by', 'kz', 'uz', 'net'].map((tld) => `*://api.music.yandex.${tld}/tracks/*`);
const YANDEX_FILE_URLS = ['*://*.mds.yandex.net/*'];
const YANDEX_SOURCE = 'Яндекс Музыка';

// Ссылка на файл с текстом → номер трека, для которого её выдал API
const pendingDownloads = new Map();

// Журнал перехвата для «Диагностики»: что увидели и что разобрали (без самого текста)
const YANDEX_LOG_LIMIT = 10;
let yandexLog = [];

function yandexStep(text) {
  yandexLog = [new Date().toLocaleTimeString() + ' ' + text, ...yandexLog].slice(0, YANDEX_LOG_LIMIT);
  if (current) {
    current.yandexDebug = yandexLog;
    publish();
  }
}

// Копирует ответ по ходу передачи, отдаёт его странице без изменений и передаёт текст в onText
function readResponseText(requestId, onText) {
  const filter = browser.webRequest.filterResponseData(requestId);
  const chunks = [];
  filter.ondata = (event) => {
    filter.write(event.data);
    chunks.push(new Uint8Array(event.data));
  };
  filter.onstop = () => {
    filter.close();
    const bytes = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      onText(new TextDecoder('utf-8').decode(bytes));
    } catch (e) {
      console.warn('Тексты песен: не удалось разобрать ответ Яндекса', e);
    }
  };
  // Страница с service worker'ом иногда повторяет запрос в обход него — тогда здесь будет
  // ошибка «ServiceWorker fallback redirection», а данные придут во втором запросе
  filter.onerror = () => {};
}

browser.webRequest.onBeforeRequest.addListener((details) => {
  const match = details.method === 'GET' && details.url.match(/\/tracks\/([^/?#]+)\/lyrics/);
  if (!match) return;
  yandexStep(`запрос текста трека ${match[1]}`);
  readResponseText(details.requestId, (text) => {
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      // не JSON — значит, ответ с ошибкой; считаем, что текста нет
    }
    const result = data.result || data;
    if (result && result.downloadUrl) {
      pendingDownloads.set(result.downloadUrl.split('#')[0], match[1]);
      yandexStep(`ответ API: ссылка на файл получена (трек ${match[1]})`);
    } else {
      yandexStep(`ответ API без ссылки на файл — текста у трека нет (трек ${match[1]})`);
      onYandexNoLyrics();
    }
  });
}, { urls: YANDEX_API_URLS }, ['blocking']);

browser.webRequest.onBeforeRequest.addListener((details) => {
  if (details.method !== 'GET') return;
  const url = details.url.split('#')[0];
  const trackId = pendingDownloads.get(url);
  if (!trackId) return;
  readResponseText(details.requestId, (text) => {
    pendingDownloads.delete(url);
    const synced = parseSynced(text);
    const lines = synced.length ? synced : parsePlain(text);
    yandexStep(`файл текста: строк ${lines.length}, с таймингами ${synced.length} (трек ${trackId})`);
    if (!lines.some((line) => line.text)) return;
    onYandexLyrics({ status: 'found', source: YANDEX_SOURCE, sourceId: trackId, synced: synced.length > 0, lines });
  });
}, { urls: YANDEX_FILE_URLS }, ['blocking']);
