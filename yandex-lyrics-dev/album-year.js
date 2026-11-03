// Год альбома для заголовка панели.
//
// В navigator.mediaSession года нет: там только название, исполнитель, альбом и обложка.
// Год есть у Яндекса — у каждого трека в albums[] лежит year. Берём его сначала из ответов,
// которые плеер и так загружает сам (очередь, сведения о треке, поиск): копируем их по ходу
// передачи через webRequest и разбираем как JSON. Если перехват ничего не дал — спрашиваем
// поиск API сами. Найденный год кешируем в storage.local по ключу песни, чтобы не спрашивать
// дважды.

const ALBUM_YEAR_PREFIX = 'ay:';
const ALBUM_YEAR_API = 'https://api.music.yandex.ru';
// Ответы больше этого не разбираем: очередь целиком бывает в мегабайтах
const ALBUM_YEAR_MAX_BYTES = 12 * 1024 * 1024;
// Предохранитель на обход очень большого JSON
const ALBUM_YEAR_MAX_NODES = 200000;
// Ниже этого балла найденный поиском трек считаем другой песней
const ALBUM_YEAR_MIN_SCORE = 5;
const YEAR_LOG_LIMIT = 8;
// Сколько песен помнить за сеанс: очередь бывает на сотню треков
const ALBUM_YEAR_SESSION_LIMIT = 500;

// Годы из перехваченных ответов за этот сеанс: ключ песни → [{ album, year }, …]
// (у одной песни их несколько: альбомная версия, сборник, переиздание)
const yearBySong = new Map();
// Идущие запросы в поиск, чтобы не дублировать их для одного и того же трека
const yearRequests = new Map();

let yearLog = [];

function yearStep(text) {
  yearLog = [new Date().toLocaleTimeString() + ' ' + text, ...yearLog].slice(0, YEAR_LOG_LIMIT);
  if (current) {
    current.yearDebug = yearLog;
    publish();
  }
}

// Из нескольких изданий берём то, что играет (по названию альбома), иначе первое с годом
function pickYearEntry(entries, albumName) {
  const withYear = (entries || []).filter((entry) => entry && entry.year);
  if (!withYear.length) return null;
  const wanted = normalize(albumName || '');
  const same = wanted && withYear.find((entry) => looselyEqual(normalize(entry.album), wanted));
  return same || withYear[0];
}

// Год уже пришёл перехватом, а трек сейчас играет — сразу показываем
function applyYearToCurrent(entries) {
  if (!current || !current.track) return;
  const entry = pickYearEntry(entries, current.track.album);
  if (!entry || current.albumYear === entry.year) return;
  current.albumYear = entry.year;
  publish();
  yearStep(`перехват ответа: «${entry.album}» · ${entry.year}`);
}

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

// Копирует ответ по ходу передачи, отдаёт странице без изменений и разбирает как JSON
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
  // ошибка «ServiceWorker fallback redirection», а данные придут во втором запросе
  filter.onerror = () => {};
}

const artistNames = (item) => (item.artists || []).map((a) => (a && a.name) || '').join(', ');

browser.webRequest.onBeforeRequest.addListener((details) => {
  if (details.method !== 'GET' && details.method !== 'POST') return;
  // Ответы с текстом песни разбирает yandex.js: второй фильтр на тот же запрос не поставить
  if (/\/lyrics(?:[?#]|$)/.test(details.url)) return;
  readJsonResponse(details.requestId, (data) => {
    scanTracks(data, (item) => {
      const key = songKey({ artist: artistNames(item), title: item.title });
      const entries = yearBySong.get(key) || [];
      let added = false;
      for (const album of item.albums || []) {
        if (!album || !album.year || !album.title) continue;
        const title = String(album.title);
        if (entries.some((entry) => entry.album === title && entry.year === album.year)) continue;
        entries.push({ album: title, year: album.year });
        added = true;
      }
      if (!added) return;
      yearBySong.set(key, entries);
      if (yearBySong.size > ALBUM_YEAR_SESSION_LIMIT) yearBySong.delete(yearBySong.keys().next().value);
      if (current && current.track && songKey(current.track) === key) applyYearToCurrent(entries);
    });
  });
}, { urls: ['*://api.music.yandex.*/*'], types: ['xmlhttprequest'] }, ['blocking']);

// Насколько найденный поиском трек похож на играющий: название, исполнитель, альбом, длительность
function albumYearScore(item, track) {
  const title = normalize(track.title);
  const itemTitle = normalize(item.title);
  const artist = normalize(firstArtist(track.artist));
  const itemArtist = normalize(firstArtist(artistNames(item)));
  let s = 0;
  if (title === itemTitle) s += 4;
  else if (looselyEqual(title, itemTitle)) s += 2;
  if (looselyEqual(artist, itemArtist)) s += 3;
  const wanted = normalize(track.album || '');
  if (wanted && (item.albums || []).some((a) => a && a.title && looselyEqual(normalize(a.title), wanted))) s += 2;
  const seconds = item.durationMs ? item.durationMs / 1000 : null;
  if (track.duration && seconds && Math.abs(track.duration - seconds) <= 3) s += 2;
  return s;
}

// Подстраховка: свой запрос к поиску Яндекс Музыки (отдаёт данные без токена)
async function searchAlbumYear(track) {
  const text = [firstArtist(track.artist), track.title].filter(Boolean).join(' ');
  const url = ALBUM_YEAR_API + '/search?' + new URLSearchParams({ text, type: 'all', page: '0' });
  const res = await fetch(url);
  if (!res.ok) throw new Error('поиск Яндекса ответил ' + res.status);
  const data = await res.json();
  const items = (data.result && data.result.tracks && data.result.tracks.results) || [];
  let best = null;
  let bestScore = -Infinity;
  for (const item of items) {
    const s = albumYearScore(item, track);
    if (s > bestScore) {
      best = item;
      bestScore = s;
    }
  }
  if (!best || bestScore < ALBUM_YEAR_MIN_SCORE) {
    yearStep(`поиск: подходящего трека нет (лучший балл ${bestScore === -Infinity ? '—' : bestScore})`);
    return null;
  }
  const entry = pickYearEntry(
    (best.albums || []).map((a) => ({ album: String((a && a.title) || ''), year: a && a.year })),
    track.album,
  );
  if (!entry) {
    yearStep(`поиск: у трека «${best.title}» нет года альбома`);
    return null;
  }
  yearStep(`поиск: ${best.title} — «${entry.album}» · ${entry.year} (балл ${bestScore})`);
  return entry;
}

// Год альбома для трека: { album, year } или null. Без сети, если он уже сохранён
// или пришёл перехватом ответа плеера.
async function albumYearFor(track) {
  const key = songKey(track);
  const saved = (await browser.storage.local.get(ALBUM_YEAR_PREFIX + key))[ALBUM_YEAR_PREFIX + key];
  // Сохранённое подходит, только если это тот же альбом: та же песня бывает в сборниках
  if (saved && saved.year && looselyEqual(normalize(saved.album), normalize(track.album || ''))) {
    yearStep(`из сохранённого: «${saved.album}» · ${saved.year}`);
    return saved;
  }
  const fromTraffic = pickYearEntry(yearBySong.get(key), track.album);
  if (fromTraffic) return fromTraffic;

  if (!yearRequests.has(key)) {
    yearRequests.set(key, searchAlbumYear(track)
      .catch((e) => {
        yearStep('поиск не удался: ' + String((e && e.message) || e));
        return null;
      })
      .finally(() => yearRequests.delete(key)));
  }
  const found = await yearRequests.get(key);
  if (found) await browser.storage.local.set({ [ALBUM_YEAR_PREFIX + key]: found });
  return found;
}
