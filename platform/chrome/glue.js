// Связка перехвата Chrome с общим фоном: page-bridge → content.js → сюда.
// Формат тот же, что у yandex.js в Firefox, поэтому дальше работает общий код background.js:
// onYandexLyrics()/onYandexNoLyrics() будят ожидание текста, rememberTrackYears() обновляет
// год альбома.

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!current || !sender.tab || sender.tab.id !== current.tabId) return;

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
  }
});
