// Перехват ответов плеера для года альбома — только Firefox: в Chrome то же самое делает
// page-bridge.js в мире страницы, потому что в MV3 нет блокирующего webRequest.
// Копируем ответы по ходу передачи, отдаём странице без изменений и вытаскиваем из JSON
// треки с их изданиями.

// Ответы больше этого не разбираем: очередь целиком бывает в мегабайтах
const ALBUM_YEAR_MAX_BYTES = 12 * 1024 * 1024;
// Предохранитель на обход очень большого JSON
const ALBUM_YEAR_MAX_NODES = 200000;

// Обход JSON в поисках треков: у них есть название, исполнители и список альбомов
function scanTracks(root, visit) {
  const stack = [root];
  let budget = ALBUM_YEAR_MAX_NODES;
  while (stack.length && budget-- > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const value of node) stack.push(value);
      continue;
    }
    if (typeof node.title === 'string' && Array.isArray(node.albums) && Array.isArray(node.artists)) {
      visit(node);
    }
    for (const key in node) {
      const value = node[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

// Копирует ответ по ходу передачи, отдаёт его странице без изменений и разбирает как JSON
function readJsonResponse(requestId, onJson) {
  let filter;
  try {
    filter = browser.webRequest.filterResponseData(requestId);
  } catch {
    return; // запрос уже разбирает кто-то другой
  }
  const chunks = [];
  let size = 0;
  let tooBig = false;
  filter.ondata = (event) => {
    filter.write(event.data);
    if (tooBig) return;
    size += event.data.byteLength;
    if (size > ALBUM_YEAR_MAX_BYTES) {
      tooBig = true; // такой ответ не нужен, но странице его отдаём целиком
      chunks.length = 0;
      return;
    }
    chunks.push(new Uint8Array(event.data));
  };
  filter.onstop = () => {
    filter.close();
    if (tooBig || !chunks.length) return;
    try {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const text = new TextDecoder('utf-8').decode(bytes);
      if (!/^\s*[{[]/.test(text)) return; // не JSON (например, файл текста песни)
      onJson(JSON.parse(text));
    } catch {
      // битый или неожиданный ответ — просто не используем
    }
  };
  // Страница с service worker'ом иногда повторяет запрос в обход него — тогда здесь будет
  // ошибка «ServiceWorker fallback Redirection», а данные придут во втором запросе
  filter.onerror = () => {};
}

const trackYears = (item) => (item.albums || [])
  .filter((album) => album && album.year && album.title)
  .map((album) => ({ album: String(album.title), year: album.year }));

browser.webRequest.onBeforeRequest.addListener((details) => {
  if (details.method !== 'GET' && details.method !== 'POST') return;
  // Ответы с текстом песни разбирает yandex.js: второй фильтр на тот же запрос не поставить
  if (/\/lyrics(?:[?#]|$)/.test(details.url)) return;
  readJsonResponse(details.requestId, (data) => {
    const tracks = [];
    scanTracks(data, (item) => {
      const albums = trackYears(item);
      if (!albums.length) return;
      tracks.push({
        artist: (item.artists || []).map((a) => (a && a.name) || '').join(', '),
        title: item.title,
        albums,
      });
    });
    if (tracks.length) rememberTrackYears(tracks);
  });
}, { urls: ['*://api.music.yandex.*/*'], types: ['xmlhttprequest'] }, ['blocking']);
