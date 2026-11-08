// Обращение к DeepSeek через его веб-чат в отдельной вкладке Firefox
// (на самой странице работает deepseek-page.js). Запросы идут строго по одному,
// каждый — в новом чате. Результаты кешируются в storage.local.

const DEEPSEEK_URL = 'https://chat.deepseek.com/';
const PAGE_LOAD_TIMEOUT_MS = 30000;

// Готовые отказы DeepSeek; ищем их только в начале ответа (см. deepseek_web_client.py)
const REFUSAL_MARKERS = [
  'beyond my current scope',
  'за пределами моей текущей компетенции',
  'выходит за рамки моей текущей компетенции',
];

let deepseekTabId = null;
let deepseekQueue = Promise.resolve();
let deepseekPending = 0; // запросы в очереди и в работе

class DeepSeekError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pingDeepSeekTab(tabId) {
  try {
    return await browser.tabs.sendMessage(tabId, { type: 'deepseek-ping' });
  } catch {
    return null; // страница ещё грузится, и скрипта на ней пока нет
  }
}

// Ответ пришёл, но вкладка DeepSeek была в фоне — сайт не монтирует сообщение, пока страница
// не покажется. На пару секунд выводим её на экран и возвращаем прежнюю вкладку.
let waking = false;

async function wakeDeepSeekTab() {
  if (waking || deepseekTabId === null) return;
  waking = true;
  try {
    const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!active || active.id === deepseekTabId) return;
    await browser.tabs.update(deepseekTabId, { active: true });
    await sleep(2500);
    await browser.tabs.update(active.id, { active: true }).catch(() => {});
  } catch {
    // не вышло переключить — попробуем в следующий раз
  } finally {
    waking = false;
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'deepseek-wake') wakeDeepSeekTab();
});

// Открывает новый чат во вкладке расширения (создаёт её при первом запросе)
async function openFreshChat() {
  let tabId = null;
  if (deepseekTabId !== null) {
    try {
      tabId = (await browser.tabs.get(deepseekTabId)).id;
    } catch {
      tabId = null; // вкладку закрыли
    }
  }

  let previous = null;
  if (tabId === null) {
    tabId = (await browser.tabs.create({ url: DEEPSEEK_URL, active: false })).id;
    deepseekTabId = tabId;
  } else {
    previous = await pingDeepSeekTab(tabId);
    await browser.tabs.update(tabId, { url: DEEPSEEK_URL });
  }

  // Ждём, пока ответит скрипт уже новой страницы, а не той, что была до перехода
  const deadline = Date.now() + PAGE_LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(1000);
    const state = await pingDeepSeekTab(tabId);
    if (!state || (previous && state.instanceId === previous.instanceId)) continue;
    if (state.login) {
      throw new DeepSeekError('login', 'Нужно войти в DeepSeek: откройте chat.deepseek.com в Firefox и выполните вход.');
    }
    if (state.ready) return tabId;
  }
  throw new DeepSeekError('timeout', 'Страница DeepSeek не загрузилась за 30 секунд.');
}

// Закрывает вкладку DeepSeek, когда очередь опустела (настройка «Закрывать вкладку»)
function closeDeepSeekTabIfIdle() {
  if (deepseekPending > 0 || !settings.closeDeepSeekTab || deepseekTabId === null) return;
  browser.tabs.remove(deepseekTabId).catch(() => {});
  deepseekTabId = null;
}

function askDeepSeek(prompt, { search = false } = {}) {
  deepseekPending++;
  const run = deepseekQueue.then(async () => {
    const tabId = await openFreshChat();
    const res = await browser.tabs.sendMessage(tabId, { type: 'deepseek-ask', prompt, search });
    if (!res || !res.ok) {
      throw new DeepSeekError(res ? res.code : 'ui', res ? res.error : 'Страница DeepSeek не ответила.');
    }
    return res.text;
  });
  deepseekQueue = run.catch(() => {}).then(() => {
    deepseekPending--;
    closeDeepSeekTabIfIdle();
  });
  return run;
}

// Достаёт JSON из ответа: модель может обернуть его в блок кода или добавить пояснения
function parseDeepSeekJson(text) {
  const head = text.slice(0, 400).toLowerCase();
  if (REFUSAL_MARKERS.some((marker) => head.includes(marker))) {
    throw new DeepSeekError('refusal', 'DeepSeek отказался отвечать.');
  }
  // В режиме поиска в ответ попадают ссылки на источники вида [citation:1]
  const cleaned = text.replace(/\[citation:\d+\]/g, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) throw new DeepSeekError('format', 'В ответе DeepSeek нет JSON.');
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new DeepSeekError('format', 'DeepSeek ответил некорректным JSON.');
  }
}

// Русский текст переводить не нужно. Украинский и белорусский отличаем по своим буквам.
function isRussianText(lines) {
  const text = lines.map((line) => line.text).join(' ');
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return false;
  const cyrillic = text.match(/[а-яё]/giu) || [];
  return cyrillic.length / letters.length > 0.6 && !/[іїєґў]/i.test(text);
}

// Перевод текста из базы на язык lang (код из TARGET_LANGUAGES). shouldProceed вызывается
// перед самим запросом к DeepSeek и может его отменить (например, если трек уже переключили);
// тогда возвращается null.
function translationCacheKey(track, lyrics, lang) {
  return 'tr:' + lang + ':' + lyrics.source + ':' + (lyrics.sourceId || '') + ':' + songKey(track);
}

async function translateLyrics(track, lyrics, lang, shouldProceed) {
  const target = TARGET_LANGUAGES[lang] || TARGET_LANGUAGES.ru;
  const cacheKey = translationCacheKey(track, lyrics, lang);
  const cached = (await browser.storage.local.get(cacheKey))[cacheKey];
  if (cached) return cached;
  if (!(await shouldProceed())) return null;

  // Пустые строки (паузы между куплетами) не отправляем, а нумеруем только строки с текстом
  const indices = [];
  lyrics.lines.forEach((line, i) => {
    if (line.text) indices.push(i);
  });
  const numbered = indices.map((idx, n) => (n + 1) + '. ' + lyrics.lines[idx].text).join('\n');

  const prompt = [
    `Переведи на ${target.acc} язык текст песни «${track.title}» (${track.artist}).`,
    `Ниже ${indices.length} пронумерованных строк оригинала. Переводи по смыслу, сохраняя образы и настроение; идиомы и сленг передавай подходящими аналогами. Если строка уже на ${target.prep}, повтори её без изменений.`,
    'Ответь строго одним JSON-объектом, без markdown и пояснений:',
    '{"language": "<код языка оригинала по ISO 639-1>", "translation": {"1": "перевод строки 1", "2": "перевод строки 2", ...}}',
    `В объекте translation должно быть ровно ${indices.length} ключей — по одному на каждую строку.`,
    '',
    numbered,
  ].join('\n');

  const data = parseDeepSeekJson(await askDeepSeek(prompt));
  const translation = data.translation || {};
  const lines = lyrics.lines.map(() => '');
  let missing = 0;
  indices.forEach((idx, n) => {
    const value = Array.isArray(translation) ? translation[n] : translation[String(n + 1)];
    if (typeof value === 'string' && value.trim()) lines[idx] = value.trim();
    else missing++;
  });
  if (missing === indices.length) throw new DeepSeekError('format', 'DeepSeek не прислал перевод.');

  const result = { status: 'done', language: String(data.language || ''), lines, missing };
  await browser.storage.local.set({ [cacheKey]: result });
  return result;
}

// Поиск текста через DeepSeek с поиском в интернете — для песен, которых нет в LRCLIB.
// Возвращает { lyrics, translation }, null, если текст не найден, или тоже null,
// если shouldProceed отменил запрос.
async function findLyricsWithDeepSeek(track, lang, shouldProceed) {
  const target = TARGET_LANGUAGES[lang] || TARGET_LANGUAGES.ru;
  const cacheKey = 'dsl:' + lang + ':' + songKey(track);
  const cached = (await browser.storage.local.get(cacheKey))[cacheKey];
  if (cached) return cached;
  if (!(await shouldProceed())) return null;

  const album = track.album ? ` (альбом «${track.album}»)` : '';
  const prompt = [
    `Найди в интернете точный текст песни «${track.title}» исполнителя ${track.artist}${album}.`,
    'Правила:',
    '- Не выдумывай и не достраивай строки. Если точный текст найти не удалось, ответь {"found": false}.',
    '- Если это инструментальная композиция без слов, ответь {"instrumental": true}.',
    `- Иначе ответь {"found": true, "language": "<код языка по ISO 639-1>", "lines": [{"o": "строка оригинала", "t": "перевод строки на ${target.acc}"}, ...]}.`,
    '- Пустую строку между куплетами передавай как {"o": "", "t": ""}.',
    `- Если песня на ${target.prep} языке, поле "t" оставляй пустым.`,
    'Ответь строго одним JSON-объектом, без markdown и пояснений.',
  ].join('\n');

  const data = parseDeepSeekJson(await askDeepSeek(prompt, { search: true }));

  let result;
  if (data.instrumental) {
    result = { lyrics: { status: 'instrumental', source: 'DeepSeek' }, translation: null };
  } else if (data.found && Array.isArray(data.lines) && data.lines.some((l) => l && (l.o || typeof l === 'string'))) {
    const original = data.lines.map((l) => (typeof l === 'string' ? l : String((l && l.o) || '')).trim());
    const translated = data.lines.map((l) => (l && typeof l === 'object' ? String(l.t || '').trim() : ''));
    const lines = original.map((text) => ({ time: null, text }));
    const lyrics = { status: 'found', source: 'DeepSeek', unverified: true, synced: false, lines };
    const translation = lang === 'ru' && isRussianText(lines)
      ? { status: 'skip', language: 'ru' }
      : { status: 'done', language: String(data.language || ''), lines: translated, missing: 0 };
    result = { lyrics, translation };
  } else {
    return null;
  }

  await browser.storage.local.set({ [cacheKey]: result });
  return result;
}
