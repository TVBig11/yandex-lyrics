// Заглушки для частей Firefox-версии, которые в Chrome ещё не перенесены.
// Этап 2 добавит перехват ответов плеера (текст Яндекса и год альбома),
// этап 3 — сбор звука и тайминги. Пока фон работает так, будто этих источников нет.
//
// Часть имён (yandexSession, fetchYandexLyrics, onYandexLyrics, onYandexNoLyrics)
// объявлена в background.js, поэтому здесь их дублировать нельзя.

const YANDEX_SOURCE = 'Яндекс Музыка';
let yandexLog = [];
// Журнал года альбома (в Firefox его ведёт album-year.js)
let yearLog = [];

// Запись шага перехвата в журнал — в Chrome перехвата нет, но функция нужна коду фона
function yandexStep(text) {
  yandexLog = [new Date().toLocaleTimeString() + ' ' + text, ...yandexLog].slice(0, 10);
  if (current) {
    current.yandexDebug = yandexLog;
    publish();
  }
}

async function withSavedTimings(track, lyrics) {
  return lyrics;
}

function cancelTimings() {}

async function albumYearFor() {
  return null;
}
