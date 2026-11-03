// Поиск текста песни в открытой базе LRCLIB (https://lrclib.net).
// Найденные тексты кешируются в storage.local, чтобы не запрашивать одну песню дважды.

const LRCLIB_URL = 'https://lrclib.net/api/search';
const LRCLIB_HEADERS = { 'Lrclib-Client': 'yandex-lyrics-firefox/0.2' };
const CACHE_PREFIX = 'lyrics:';

// Ниже этого балла найденная запись считается другой песней
const MIN_SCORE = 5;

// Приводит название к виду, удобному для сравнения: без регистра, скобок, знаков и «ё»
function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/ё/g, 'е')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Яндекс перечисляет исполнителей через запятую; для поиска обычно хватает первого
function firstArtist(artist) {
  return String(artist || '').split(/,|&| feat\.? | ft\.? /i)[0].trim();
}

// Ключ песни для всех сохранённых текстов и переводов: первый исполнитель и название —
// так песня не «теряется», если Яндекс поменяет список исполнителей
function songKey(track) {
  return normalize(firstArtist(track.artist)) + '|' + normalize(track.title);
}

function looselyEqual(a, b) {
  return a && b && (a === b || a.includes(b) || b.includes(a));
}

function score(item, track) {
  if (!item.plainLyrics && !item.syncedLyrics && !item.instrumental) return -Infinity;

  const title = normalize(track.title);
  const itemTitle = normalize(item.trackName);
  const artist = normalize(firstArtist(track.artist));
  const itemArtist = normalize(item.artistName);

  let s = 0;
  if (title === itemTitle) s += 4;
  else if (looselyEqual(title, itemTitle)) s += 2;
  if (looselyEqual(artist, itemArtist)) s += 3;
  if (item.syncedLyrics) s += 1;
  // Длительность помогает выбрать нужную версию (альбомную, а не концертную)
  if (track.duration && item.duration && Math.abs(track.duration - item.duration) <= 3) s += 2;
  return s;
}

// На тяжёлые запросы (особенно свободный поиск q) LRCLIB иногда отвечает 503
// «The server is busy, please retry in a moment» — один раз повторяем после паузы.
async function searchLrclib(params) {
  const url = LRCLIB_URL + '?' + new URLSearchParams(params);
  let res = await fetch(url, { headers: LRCLIB_HEADERS });
  if (res.status === 503) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    res = await fetch(url, { headers: LRCLIB_HEADERS });
  }
  if (!res.ok) throw new Error('LRCLIB ответил ' + res.status);
  return res.json();
}

// Метка времени слова в расширенном LRC: «[00:12.00] <00:12.00>слово <00:12.50>другое»
const WORD_TAG_RE = /<(\d+):(\d+(?:\.\d+)?)>/g;

function parseSynced(lrc) {
  const lines = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const m = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (!m) continue;
    const time = Number(m[1]) * 60 + Number(m[2]);
    const line = { time, text: m[3].replace(WORD_TAG_RE, '').replace(/\s+/g, ' ').trim() };
    const words = parseWords(m[3], time);
    if (words) line.words = words;
    lines.push(line);
  }
  return lines;
}

// Слова строки с их временем — только если в строке есть пословные метки
function parseWords(body, lineTime) {
  // split с группами в выражении даёт [текст, мин, сек, текст, мин, сек, текст, …]
  const parts = body.split(WORD_TAG_RE);
  if (parts.length < 4) return null;
  const words = [];
  if (parts[0].trim()) words.push({ time: lineTime, text: parts[0].replace(/\s+/g, ' ') });
  for (let i = 1; i + 2 < parts.length; i += 3) {
    const text = parts[i + 2].replace(/\s+/g, ' ');
    if (text.trim()) words.push({ time: Number(parts[i]) * 60 + Number(parts[i + 1]), text });
  }
  return words.length ? words : null;
}

function parsePlain(text) {
  return text.split(/\r?\n/).map((line) => ({ time: null, text: line.trim() }));
}

function toLyrics(item) {
  if (item.instrumental) return { status: 'instrumental', source: 'LRCLIB' };
  const synced = Boolean(item.syncedLyrics);
  return {
    status: 'found',
    source: 'LRCLIB',
    sourceId: item.id,
    synced,
    lines: synced ? parseSynced(item.syncedLyrics) : parsePlain(item.plainLyrics),
  };
}

// Возвращает найденный текст или null, если в LRCLIB подходящей записи нет.
// onLog получает по строке на каждый шаг — для «Диагностики» (без самого текста).
async function findLyrics(track, onLog = () => {}) {
  const cacheKey = CACHE_PREFIX + songKey(track);
  const cached = (await browser.storage.local.get(cacheKey))[cacheKey];
  if (cached) {
    onLog(`из сохранённого: запись ${cached.sourceId || '—'}`);
    return cached;
  }

  // Сначала точный поиск по полям, затем всё более свободный.
  // Если исполнитель один, второй запрос совпал бы с первым — пропускаем его.
  const attempts = [{ track_name: track.title, artist_name: track.artist }];
  if (firstArtist(track.artist) !== track.artist) {
    attempts.push({ track_name: track.title, artist_name: firstArtist(track.artist) });
  }
  attempts.push({ q: firstArtist(track.artist) + ' ' + normalize(track.title) });

  let best = null;
  let bestScore = -Infinity;
  let failures = 0;
  for (const params of attempts) {
    const query = Object.entries(params).map(([k, v]) => `${k}=«${v}»`).join(' ');
    let items;
    try {
      items = await searchLrclib(params);
    } catch (e) {
      // Сбой одного запроса — не повод бросать поиск: следующий может пройти
      failures++;
      onLog(`${query} → ошибка: ${e.message}`);
      continue;
    }
    onLog(`${query} → записей: ${items.length}`);
    for (const item of items) {
      const s = score(item, track);
      if (s > bestScore) {
        best = item;
        bestScore = s;
      }
    }
    if (bestScore >= MIN_SCORE) break;
  }
  // Ошибку показываем, только если не прошёл ни один запрос — иначе это просто «не нашли»
  if (failures === attempts.length) throw new Error('LRCLIB не ответил ни на один запрос');
  if (!best || bestScore < MIN_SCORE) {
    onLog(best ? `подходящей записи нет: лучшая ${best.id}, балл ${bestScore} из нужных ${MIN_SCORE}` : 'ничего не найдено');
    return null;
  }

  onLog(`выбрана запись ${best.id} (балл ${bestScore}${best.syncedLyrics ? ', с таймингами' : ''})`);
  const lyrics = toLyrics(best);
  await browser.storage.local.set({ [cacheKey]: lyrics });
  return lyrics;
}
