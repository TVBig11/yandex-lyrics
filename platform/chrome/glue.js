// Связка перехвата Chrome с общим фоном: page-bridge → content.js → сюда.
// Формат тот же, что у yandex.js в Firefox, поэтому дальше работает общий код background.js:
// onYandexLyrics()/onYandexNoLyrics() будят ожидание текста, rememberTrackYears() обновляет
// год альбома.

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!current || !sender.tab || sender.tab.id !== current.tabId) return;

  // Номер трека в Яндекс Музыке — он же нужен, чтобы попросить mp3-вариант для таймингов
  if (msg.trackId) current.yandexTrackId = msg.trackId;

  if (msg.type === 'ym-request') {
    yandexStep(`запрос текста трека ${msg.trackId}`);
  } else if (msg.type === 'ym-link') {
    yandexStep(`ответ API: ссылка на файл получена (трек ${msg.trackId})`);
  } else if (msg.type === 'ym-no-lyrics') {
    yandexStep(`ответ API без ссылки на файл — текста у трека нет (трек ${msg.trackId})`);
    onYandexNoLyrics();
  } else if (msg.type === 'ym-lyrics') {
    const synced = parseSynced(msg.text);
    const lines = synced.length ? synced : parsePlain(msg.text);
    yandexStep(`файл текста: строк ${lines.length}, с таймингами ${synced.length} (трек ${msg.trackId})`);
    if (!lines.some((line) => line.text)) return;
    onYandexLyrics({
      status: 'found',
      source: YANDEX_SOURCE,
      sourceId: msg.trackId,
      synced: synced.length > 0,
      lines,
    });
  } else if (msg.type === 'ym-tracks') {
    rememberTrackYears(msg.tracks);
    // Запоминаем номер трека для текущей песни: он нужен, чтобы просить mp3 для таймингов
    if (current && current.track && Array.isArray(msg.tracks)) {
      const key = songKey(current.track);
      const match = msg.tracks.find((item) => item && item.id && songKey({ artist: item.artist, title: item.title }) === key);
      if (match) current.yandexTrackId = match.id;
    }
  }
});

// --- Whisper в offscreen-документе ---
// Service worker нельзя использовать для долгого расчёта: Chrome его усыпит. Поэтому
// расшифровка и распознавание идут в отдельной невидимой странице (offscreen).

let offscreenJobKey = null;

async function ensureOffscreen() {
  try {
    if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Расшифровка звука и распознавание Whisper для таймингов',
    });
  } catch (e) {
    // Документ уже создан (гонка двух запросов) — это не ошибка
    if (!/single offscreen|already/i.test(String((e && e.message) || e))) throw e;
  }
}

async function offscreenWhisper(job, opts) {
  await ensureOffscreen();
  offscreenJobKey = job.key;
  try {
    const response = await browser.runtime.sendMessage({
      type: 'offscreen-transcribe',
      bytesBase64: opts.bytesBase64,
      model: opts.model,
      device: opts.device,
      precision: opts.precision,
      bufferCache: opts.bufferCache,
      language: opts.language,
      languageNote: opts.languageNote,
      trackSeconds: opts.trackSeconds,
    });
    if (!response) throw new Error('offscreen-документ не ответил');
    if (!response.ok) throw new Error(response.error || 'распознавание не удалось');
    return { words: response.words };
  } finally {
    offscreenJobKey = null;
  }
}

// Ход расчёта из offscreen — в панель, как в Firefox
browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'offscreen-progress' && offscreenJobKey
    && typeof timingsJob !== 'undefined' && timingsJob && timingsJob.key === offscreenJobKey) {
    setTimingsState(offscreenJobKey, 'running', msg.text, false);
  }
});
