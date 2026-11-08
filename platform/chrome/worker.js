// Фоновый скрипт Chrome (MV3). В service worker нет общей страницы, поэтому подключаем
// те же модули, что и в Firefox, через importScripts — порядок важен: platform.js первым,
// он дополняет пространство имён browser.
importScripts(
  'platform.js',
  'settings.js',
  'lrclib.js',
  'deepseek.js',
  'album-year.js',
  'whisper/align.js',
  'whisper/timings.js',
  'stubs.js',
  'background.js',
  'glue.js',
);

// Клик по иконке сразу открывает боковую панель (в Chrome нет команды «переключить»)
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
