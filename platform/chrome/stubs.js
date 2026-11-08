// Заглушки для частей Firefox-версии, которых в Chrome нет.
// Сейчас таких нет: перехват текста Яндекса, год альбома, тайминги и Whisper перенесены.
// Файл остаётся, потому что его подключает worker.js, и сюда удобно добавлять новые заглушки.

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
