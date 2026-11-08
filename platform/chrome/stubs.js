// Заглушки для частей Firefox-версии, которые в Chrome ещё не перенесены.
// Этап 2 добавит перехват ответов плеера (текст Яндекса и год альбома),
// этап 3 — сбор звука и тайминги. Пока фон работает так, будто этих источников нет.
//
// Часть имён (yandexSession, fetchYandexLyrics, onYandexLyrics, onYandexNoLyrics)
// объявлена в background.js, поэтому здесь их дублировать нельзя.

const YANDEX_SOURCE = 'Яндекс Музыка';
let yandexLog = [];

async function withSavedTimings(track, lyrics) {
  return lyrics;
}

function cancelTimings() {}

async function albumYearFor() {
  return null;
}
