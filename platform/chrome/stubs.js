// Заглушки для частей Firefox-версии, которые в Chrome ещё не перенесены.
// Сейчас это только тайминги по звуку (этап 3): сбор звука и Whisper.
// Всё остальное — настоящий общий код.

const YANDEX_SOURCE = 'Яндекс Музыка';
let yandexLog = [];

// Запись шага перехвата в журнал «Диагностики» (в Firefox это делает yandex.js)
function yandexStep(text) {
  yandexLog = [new Date().toLocaleTimeString() + ' ' + text, ...yandexLog].slice(0, 10);
  if (current) {
    current.yandexDebug = yandexLog;
    publish();
  }
}

// Тайминги по звуку: в Chrome пока нет ни сбора звука, ни расчёта
async function withSavedTimings(track, lyrics) {
  return lyrics;
}

function cancelTimings() {}
