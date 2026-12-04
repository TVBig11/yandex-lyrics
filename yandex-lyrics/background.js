// Хранит сведения о текущем треке в storage.local, откуда их читает боковая панель.
// При смене трека ищет текст: сначала с таймингами у самой Яндекс Музыки (yandex.js),
// затем в LRCLIB (lrclib.js), а если нет и там — через DeepSeek (deepseek.js).
// Найденный текст переводит через DeepSeek. Если для песни рассчитаны тайминги по звуку
// (whisper/timings.js), подставляет их в текст.
// Если Яндекс Музыка открыта в нескольких вкладках, панель показывает ту, где музыка играет.

// Пауза перед обращением к DeepSeek: когда треки быстро перелистывают,
// не стоит отправлять запрос по каждому из них
const DEEPSEEK_DELAY_MS = 4000;
// Если трек стоит на паузе в ожидании перевода, ждать перелистывания почти незачем
const DEEPSEEK_DELAY_HOLD_MS = 1000;
// Дольше этого трек на паузе не держим, даже если DeepSeek так и не ответил
const MAX_HOLD_MS = 240000;
// Сколько ждать текста от плеера после того, как открыли «Текст»
const YANDEX_WAIT_MS = 6000;
// Если «Текст» уже открыт, плеер сам загрузит текст нового трека — ждём его чуть меньше
const YANDEX_ALREADY_OPEN_WAIT_MS = 4000;

let settings = { ...DEFAULT_SETTINGS };
let current = null; // { tabId, track, updatedAt, lyrics, translation }

// Номер текущего поиска. Результаты устаревшего поиска (трек переключили,
// поменяли язык перевода) отбрасываются.
let runCounter = 0;
let activeRun = 0;

let hold = null; // { run, key, tabId, timer } — трек стоит на паузе, пока ищется перевод

// Ключ трека: первый исполнитель и название. Яндекс иногда меняет список исполнителей
// прямо во время трека («The Beatles» → «The Beatles, The Beatles»), и это не должно
// считаться сменой песни. Тот же ключ — в content.js и sidebar.js.
function trackKey(track) {
  return track ? (String(track.artist).split(',')[0].trim() + ' — ' + track.title).toLowerCase() : '';
}

function publish() {
  browser.storage.local.set({ nowPlaying: current });
}

function setCurrent(tabId, track) {
  const changed = !current || trackKey(track) !== trackKey(current.track);
  current = {
    tabId,
    track,
    updatedAt: Date.now(),
    lyrics: changed ? null : current.lyrics,
    translation: changed ? null : current.translation,
    // Год альбома для заголовка (см. album-year.js)
    albumYear: changed ? null : current.albumYear,
    // Ход поиска в LRCLIB для этого трека (см. loadLyrics)
    lrclibDebug: changed ? undefined : current.lrclibDebug,
    // Журнал последней попытки поставить трек на паузу (см. content.js) — для «Диагностики»
    playerDebug: current ? current.playerDebug : undefined,
    // Откуда плеер берёт звук и защищён ли он (см. content.js) — пригодится для анализа звука
    audioDebug: current ? current.audioDebug : undefined,
    // Перехват прямого аудиофайла (см. direct-audio.js)
    directDebug: current ? current.directDebug : undefined,
    // Журнал последнего незаметного открытия «Текста» в плеере (см. content.js)
    lyricsUiDebug: current ? current.lyricsUiDebug : undefined,
    // Журнал перехвата текстов Яндекса (см. yandex.js)
    yandexDebug: yandexLog,
    // Журнал поиска года альбома (см. album-year.js)
    yearDebug: yearLog,
    // Ход ответа DeepSeek в его вкладке (см. deepseek-page.js) — для «Диагностики»
    deepseekDebug: current ? current.deepseekDebug : undefined,
    // Ход расчёта таймингов по звуку (см. whisper/timings.js)
    timings: changed ? null : current.timings,
  };
  publish();
  if (changed) {
    cancelTimings();
    releaseHold();
    activeRun = ++runCounter;
    if (track) loadLyrics(track, activeRun, { allowHold: true, delayMs: DEEPSEEK_DELAY_MS });
  }
}

// Обновляет сведения, только если этот поиск всё ещё актуален
function update(run, patch) {
  if (run !== activeRun || !current) return;
  Object.assign(current, patch);
  publish();
}

// --- Пауза на время поиска ---

function startHold(run, allowHold) {
  if (!allowHold || !settings.holdUntilReady || run !== activeRun || !current || hold) return;
  const key = trackKey(current.track);
  hold = { run, key, tabId: current.tabId, timer: setTimeout(releaseHold, MAX_HOLD_MS) };
  browser.tabs.sendMessage(hold.tabId, { type: 'hold', key }).catch(() => {});
}

function releaseHold(run) {
  if (!hold || (run !== undefined && hold.run !== run)) return;
  clearTimeout(hold.timer);
  browser.tabs.sendMessage(hold.tabId, { type: 'release', key: hold.key }).catch(() => {});
  hold = null;
}

// Забыть паузу, не включая трек: его остановили для расчёта таймингов
function forgetHold() {
  if (!hold) return;
  clearTimeout(hold.timer);
  hold = null;
}

// Вызывается прямо перед запросом в сеть. Ставит трек на паузу (если включено в настройках),
// выдерживает паузу против перелистывания и сообщает, актуален ли ещё поиск.
function beforeRequest(run, { allowHold, delayMs }) {
  startHold(run, allowHold);
  const delay = hold && hold.run === run ? Math.min(delayMs, DEEPSEEK_DELAY_HOLD_MS) : delayMs;
  return sleep(delay).then(() => run === activeRun);
}

// --- Поиск текста и перевода ---

// --- Тексты Яндекс Музыки ---

let yandexWaiter = null; // { resolve, timer } — ждём текст, который плеер загрузит по нашей просьбе

// Тексты Яндекса, полученные за этот сеанс. Плеер загружает текст трека только один раз,
// поэтому, если сохранённое очистили, взять его снова можно только отсюда.
const yandexSession = new Map(); // songKey → lyrics

function rememberYandexLyrics(track, lyrics) {
  yandexSession.set(songKey(track), lyrics);
  return browser.storage.local.set({ ['ym:' + songKey(track)]: lyrics });
}

function waitYandexLyrics(ms) {
  if (yandexWaiter) {
    clearTimeout(yandexWaiter.timer);
    yandexWaiter.resolve(null);
  }
  return new Promise((resolve) => {
    yandexWaiter = { resolve, timer: setTimeout(() => { yandexWaiter = null; resolve(null); }, ms) };
  });
}

// Вызывается из yandex.js, когда API ответил, что текста у трека нет: ждать файл незачем
function onYandexNoLyrics() {
  if (!yandexWaiter) return;
  const waiter = yandexWaiter;
  yandexWaiter = null;
  clearTimeout(waiter.timer);
  waiter.resolve({ status: 'none' });
}

// Вызывается из yandex.js, когда плеер загрузил текст
function onYandexLyrics(lyrics) {
  if (yandexWaiter) {
    const waiter = yandexWaiter;
    yandexWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(lyrics);
    return;
  }
  // Никто не ждал — значит, пользователь сам открыл «Текст» у текущего трека
  if (!current || !current.track || !settings.yandexLyrics) return;
  if (current.lyrics && current.lyrics.source === YANDEX_SOURCE) return;
  const previous = { lyrics: current.lyrics, translation: current.translation };
  rememberYandexLyrics(current.track, lyrics).then(() => reload({ dropCache: false, previous }));
}

// Текст с таймингами от Яндекса: из кеша или попросив плеер его загрузить.
// Параллельные вызовы для одной песни делят один запрос: иначе «Текст» в плеере
// открывался бы несколько раз подряд.
const yandexFetches = new Map(); // songKey → Promise

async function fetchYandexLyrics(track, run) {
  // Если в сборке нет перехвата текста Яндекса — источник не участвует
  if (!PLATFORM.yandexLyrics) return null;
  const key = songKey(track);
  const cacheKey = 'ym:' + key;
  const cached = (await browser.storage.local.get(cacheKey))[cacheKey] || yandexSession.get(key);
  if (cached) return cached.status === 'found' ? cached : null; // { status: 'none' } — у Яндекса текста нет
  if (!settings.yandexLyrics || run !== activeRun || !current) return null;
  if (yandexFetches.has(key)) return yandexFetches.get(key);

  const request = requestYandexLyrics(track, run).finally(() => yandexFetches.delete(key));
  yandexFetches.set(key, request);
  return request;
}

async function requestYandexLyrics(track, run) {
  const tabId = current.tabId;
  let answer = null;
  try {
    answer = await browser.tabs.sendMessage(tabId, { type: 'ym-open' });
  } catch {
    return null;
  }
  const result = answer && answer.result;
  if (result === 'disabled') {
    // Кнопка «Текст» неактивна — у трека нет текста; запоминаем, чтобы не спрашивать снова
    await rememberYandexLyrics(track, { status: 'none' });
    return null;
  }
  if (result !== 'opened' && result !== 'already-open') return null; // кнопку не нашли

  const waitMs = result === 'opened' ? YANDEX_WAIT_MS : YANDEX_ALREADY_OPEN_WAIT_MS;
  const lyrics = await waitYandexLyrics(waitMs);
  if (!lyrics) yandexStep(`текст от плеера не пришёл за ${waitMs / 1000} с`);
  if (result === 'opened') browser.tabs.sendMessage(tabId, { type: 'ym-close' }).catch(() => {});
  // Если трек успели переключить, плеер мог загрузить текст уже другой песни
  if (run !== activeRun) return null;
  if (!lyrics) {
    // Ответа нет. Это не значит, что у Яндекса нет текста: плеер мог взять его из своей
    // памяти и не ходить в сеть. Поэтому запоминаем «нет» только до конца сеанса.
    yandexSession.set(songKey(track), { status: 'none' });
    return null;
  }
  // Ответ «текста нет» — запоминаем надолго («Заново» сбросит)
  await rememberYandexLyrics(track, lyrics);
  return lyrics.status === 'found' ? lyrics : null;
}

// --- Поиск текста и перевода ---

// Всё ли для трека уже сохранено — текст и (если нужен) перевод. Тогда паузу ставить незачем.
async function isFullyCached(track) {
  const key = songKey(track);
  const dslKey = 'dsl:' + settings.targetLang + ':' + key;
  const saved = await browser.storage.local.get(['ym:' + key, 'lyrics:' + key, dslKey]);
  const ym = saved['ym:' + key] || yandexSession.get(key);
  if (settings.yandexLyrics && !ym) return false; // Яндекс об этом треке ещё не спрашивали
  const lyrics = ym && ym.status === 'found' ? ym : saved['lyrics:' + key];
  if (!lyrics) return Boolean(saved[dslKey]);
  if (lyrics.status !== 'found' || !settings.translate) return true;
  if (settings.targetLang === 'ru' && isRussianText(lyrics.lines)) return true;
  const trKey = translationCacheKey(track, lyrics, settings.targetLang);
  return Boolean((await browser.storage.local.get(trKey))[trKey]);
}

async function loadLyrics(track, run, opts) {
  try {
    update(run, { lyrics: { status: 'loading' }, translation: null });

    // Год альбома (см. album-year.js): для поиска текста он не нужен, поэтому своим ходом
    albumYearFor(track)
      .then((found) => {
        if (found && found.year) update(run, { albumYear: found.year });
      })
      .catch(() => {});
    // Если чего-то не хватает, ставим трек на паузу сразу, до любого поиска
    if (opts.allowHold && settings.holdUntilReady && !(await isFullyCached(track))) startHold(run, true);

    // LRCLIB спрашиваем сразу, параллельно с Яндексом, и показываем её текст, пока ждём Яндекс.
    // Ход поиска пишем в «Диагностику» (lrclibDebug).
    const lrclibLog = [];
    const lrclibStep = (text) => {
      lrclibLog.push(new Date().toLocaleTimeString() + ' ' + text);
      update(run, { lrclibDebug: lrclibLog.slice() });
    };
    const lrclib = findLyrics(track, lrclibStep).catch((e) => {
      lrclibStep(e.message); // недоступна — как если бы не нашлось
      return null;
    });
    let yandexDone = false;
    lrclib.then((found) => withSavedTimings(track, found)).then((found) => {
      if (found && !yandexDone) update(run, { lyrics: found });
    });

    const yandex = await fetchYandexLyrics(track, run);
    yandexDone = true;
    const lyrics = await withSavedTimings(track, yandex || (await lrclib));

    if (lyrics) {
      update(run, { lyrics });
      if (lyrics.status === 'found') await translate(track, run, lyrics, opts);
      return;
    }

    update(run, { lyrics: { status: 'loading', via: 'DeepSeek' } });
    try {
      const found = await findLyricsWithDeepSeek(track, settings.targetLang,
        () => beforeRequest(run, opts));
      // null приходит и при отмене запроса, но тогда поиск уже неактуален и update ничего не сделает
      if (!found) update(run, { lyrics: { status: 'notfound' } });
      else update(run, { lyrics: await withSavedTimings(track, found.lyrics), translation: settings.translate ? found.translation : null });
    } catch (e) {
      update(run, { lyrics: { status: 'error', error: e.message } });
    }
  } finally {
    releaseHold(run);
  }
}

async function translate(track, run, lyrics, opts) {
  if (!settings.translate) return;
  if (settings.targetLang === 'ru' && isRussianText(lyrics.lines)) {
    update(run, { translation: { status: 'skip', language: 'ru' } });
    return;
  }
  // Текст сменился на версию Яндекса, а строки те же — берём уже готовый перевод
  const reused = reuseTranslation(opts.previous, lyrics);
  if (reused) {
    await browser.storage.local.set({ [translationCacheKey(track, lyrics, settings.targetLang)]: reused });
    update(run, { translation: reused });
    return;
  }
  update(run, { translation: { status: 'loading' } });
  try {
    const translation = await translateLyrics(track, lyrics, settings.targetLang,
      () => beforeRequest(run, opts));
    if (translation) update(run, { translation });
  } catch (e) {
    update(run, { translation: { status: 'error', error: e.message } });
  }
}

// Перевод прежнего текста, переложенный на новый по совпадению строк.
// Возвращает null, если хоть одна строка нового текста осталась без перевода.
function reuseTranslation(previous, lyrics) {
  const old = previous && previous.translation;
  if (!old || old.status !== 'done' || !previous.lyrics || !previous.lyrics.lines) return null;
  const byText = new Map();
  previous.lyrics.lines.forEach((line, i) => {
    if (line.text && old.lines[i]) byText.set(normalize(line.text), old.lines[i]);
  });
  const lines = lyrics.lines.map((line) => (line.text ? byText.get(normalize(line.text)) : ''));
  if (lines.some((value) => value === undefined)) return null;
  return { status: 'done', language: old.language, lines, missing: 0 };
}

// Повторный поиск для текущего трека — после смены настроек перевода, по кнопке «Заново»
// или когда пришёл текст Яндекса. Музыку при этом на паузу не ставим: трек уже играет.
function reload({ dropCache, previous }) {
  if (!current || !current.track) return Promise.resolve();
  const track = current.track;
  releaseHold();
  activeRun = ++runCounter;
  const run = activeRun;
  const ready = dropCache ? removeCachedSong(track) : Promise.resolve();
  return ready.then(() => loadLyrics(track, run, { allowHold: false, delayMs: 0, previous }));
}

// Сбрасывает сохранённое для песни — кроме текста Яндекса: он точный, а повторно его
// не получить — плеер, однажды загрузив текст, берёт его из своей памяти и в сеть не ходит.
// Отметку «у Яндекса текста нет» сбрасываем: вдруг в прошлый раз просто не дождались.
async function removeCachedSong(track) {
  const key = songKey(track);
  const all = await browser.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => {
    if (k === 'ym:' + key) return all[k].status !== 'found';
    return CACHE_PREFIXES.some((prefix) => k === prefix + key || (k.startsWith(prefix) && k.endsWith(':' + key)));
  });
  const session = yandexSession.get(key);
  if (session && session.status !== 'found') yandexSession.delete(key);
  await browser.storage.local.remove(keys);
}

// --- События ---

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'refresh') {
    reload({ dropCache: true });
    return;
  }
  // Диагностика со страницы DeepSeek приходит из чужой вкладки — проверять её id нельзя
  if (msg.type === 'deepseek-debug') {
    if (current) {
      current.deepseekDebug = msg.info;
      publish();
    }
    return;
  }
  const debugField = {
    'player-debug': 'playerDebug',
    'audio-debug': 'audioDebug',
    'lyrics-ui-debug': 'lyricsUiDebug',
  }[msg.type];
  if (debugField) {
    if (current && sender.tab && sender.tab.id === current.tabId) {
      current[debugField] = msg.info;
      publish();
    }
    return;
  }
  if (msg.type !== 'now-playing' || !sender.tab) return;

  const tabId = sender.tab.id;
  const track = msg.track;
  const sameTab = current && current.tabId === tabId;
  const isPlaying = track && track.playbackState === 'playing';

  // Другая вкладка забирает панель себе, только если в ней действительно играет музыка
  // или если в текущей вкладке ничего нет.
  if (!current || sameTab || isPlaying || !current.track) {
    setCurrent(tabId, track);
  }
});

browser.tabs.onRemoved.addListener((tabId) => {
  if (current && current.tabId === tabId) {
    cancelTimings();
    current = null;
    activeRun = ++runCounter;
    hold = null;
    publish();
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = settings;
  settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
  if (before.translate !== settings.translate || before.targetLang !== settings.targetLang) {
    reload({ dropCache: false });
  }
  if (!settings.holdUntilReady) releaseHold();
});

// Кнопка на панели инструментов открывает панель с текстом
browser.browserAction.onClicked.addListener((tab) => openTextPanel(tab));

loadSettings().then((loaded) => { settings = loaded; });
publish();
