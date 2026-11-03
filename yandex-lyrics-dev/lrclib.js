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
// «The server is busy, please retry in a moment». Ждём и повторяем: паузы 1,5 → 2 → 4 → 6 → 10 с,
// дальше всегда по 10 с. Другие коды не повторяем — они не про занятость сервера.
const RETRY_DELAYS = [1500, 2000, 4000, 6000, 10000];
const RETRY_DELAY_MAX = 10000;

const retryDelay = (attempt) => RETRY_DELAYS[attempt] ?? RETRY_DELAY_MAX;

// «после 1 обращения» / «после 6 обращений»
const attemptsWord = (count) => (count === 1 ? 'обращения' : 'обращений');

// Пределы поиска из настроек: сколько раз обращаться на каждом шаге и (когда долгий поиск
// выключен) сколько секунд на все шаги вместе. При включённом долгом поиске потолка нет —
// поиск ограничен только числом обращений.
function searchLimits() {
  const attempts = clampSetting(settings.lrclibAttempts, LRCLIB_LIMITS.attempts, DEFAULT_SETTINGS.lrclibAttempts);
  const budgetMs = settings.lrclibLongSearch
    ? Infinity
    : clampSetting(settings.lrclibMaxSeconds, LRCLIB_LIMITS.maxSeconds, DEFAULT_SETTINGS.lrclibMaxSeconds) * 1000;
  return { attempts, budgetMs };
}

// Ошибка «время вышло»: помечаем её, чтобы вызывающий не начинал новые запросы
function budgetError(reason, budgetMs) {
  const seconds = Math.round(budgetMs / 1000);
  const error = new Error(`потолок поиска ${seconds} с исчерпан${reason ? ` (${reason})` : ''}`);
  error.budgetExhausted = true;
  return error;
}

async function searchLrclib(params, limits, deadline, onRetry = () => {}) {
  const url = LRCLIB_URL + '?' + new URLSearchParams(params);
  for (let attempt = 0; ; attempt++) {
    // Запрос ограничен тем, что осталось от общего времени: зависший сервер не съест его целиком
    const left = deadline - Date.now();
    if (left < 1000) throw budgetError(`на обращение ${attempt + 1} времени не осталось`, limits.budgetMs);
    const options = { headers: LRCLIB_HEADERS };
    if (Number.isFinite(left)) options.signal = AbortSignal.timeout(left);
    let res;
    try {
      res = await fetch(url, options);
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw budgetError('ответа не дождались', limits.budgetMs);
      throw e;
    }
    if (res.status !== 503) {
      if (!res.ok) throw new Error('LRCLIB ответил ' + res.status);
      return res.json();
    }
    if (attempt >= limits.attempts - 1) {
      throw new Error(`LRCLIB ответил 503 после ${limits.attempts} ${attemptsWord(limits.attempts)}`);
    }
    const delay = retryDelay(attempt);
    if (deadline - Date.now() <= delay) throw budgetError(`после ${attempt + 1} ${attemptsWord(attempt + 1)}`, limits.budgetMs);
    onRetry(attempt + 1, delay);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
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

// Строка «Диагностики» про одну найденную запись: id, name, trackName, artistName,
// albumName, duration — чтобы было видно весь список, из которого выбирали.
function describeItem(item, s) {
  const field = (value) => (value === undefined || value === null || value === '' ? '—' : value);
  const duration = typeof item.duration === 'number' ? item.duration.toFixed(1) + ' с' : '—';
  const points = s === -Infinity ? 'нет текста' : String(s);
  return `    id ${field(item.id)} · name «${field(item.name)}»`
    + ` · trackName «${field(item.trackName)}» · artistName «${field(item.artistName)}»`
    + ` · albumName «${field(item.albumName)}» · ${duration} · балл ${points}`;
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

  // Сначала пробуем именно то издание, из которого играет трек: название альбома —
  // хороший различитель студийной записи, live и переизданий. Если этот шаг ничего
  // подходящего не даст, дальше идёт обычный поиск по полям, затем всё более свободный.
  // Если исполнитель один, второй запрос совпал бы с первым — пропускаем его.
  const attempts = [];
  if (track.album) {
    attempts.push({ track_name: track.title, artist_name: track.artist, album_name: track.album });
  }
  attempts.push({ track_name: track.title, artist_name: track.artist });
  if (firstArtist(track.artist) !== track.artist) {
    attempts.push({ track_name: track.title, artist_name: firstArtist(track.artist) });
  }
  attempts.push({ q: firstArtist(track.artist) + ' ' + normalize(track.title) });

  let best = null;
  let bestScore = -Infinity;
  let failures = 0;
  let timedOut = false;
  // Потолок времени (если включён долгий поиск) один на все запросы
  const limits = searchLimits();
  const deadline = limits.budgetMs === Infinity ? Infinity : Date.now() + limits.budgetMs;
  for (const params of attempts) {
    const query = Object.entries(params).map(([k, v]) => `${k}=«${v}»`).join(' ');
    let items;
    try {
      items = await searchLrclib(params, limits, deadline, (retry, delay) => {
        onLog(`${query} → 503, повтор ${retry} из ${limits.attempts - 1} через ${delay / 1000} с`);
      });
    } catch (e) {
      // Сбой одного запроса — не повод бросать поиск: следующий может пройти
      failures++;
      onLog(`${query} → ошибка: ${e.message}`);
      if (e.budgetExhausted) { timedOut = true; break; } // время вышло — новые запросы не начинаем
      continue;
    }
    onLog(`${query} → записей: ${items.length}`);
    for (const item of items) {
      const s = score(item, track);
      onLog(describeItem(item, s));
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
    const nothing = timedOut ? 'поиск прерван: вышло время' : 'ничего не найдено';
    onLog(best ? `подходящей записи нет: лучшая ${best.id}, балл ${bestScore} из нужных ${MIN_SCORE}` : nothing);
    return null;
  }

  onLog(`выбрана запись ${best.id} (балл ${bestScore}${best.syncedLyrics ? ', с таймингами' : ''})`);
  const lyrics = toLyrics(best);
  await browser.storage.local.set({ [cacheKey]: lyrics });
  return lyrics;
}
