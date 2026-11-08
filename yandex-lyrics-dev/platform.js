// Различия браузеров в одном месте.
//
// В Chrome часть имён другая: кнопка на панели инструментов — action, боковая панель — sidePanel.
// Chrome уже отдаёт глобальный browser как алиас chrome, но без browserAction, поэтому код
// расширения на нём падает. Дополняем browser через прокси, не меняя объект chrome.
if (typeof browser === 'undefined' && typeof chrome !== 'undefined') {
  globalThis.browser = chrome;
}

if (typeof browser !== 'undefined' && !browser.browserAction && typeof browser.action !== 'undefined') {
  globalThis.browser = new Proxy(browser, {
    get(target, prop) {
      // В MV3 кнопка на панели инструментов называется action
      if (prop === 'browserAction') return target.action;
      return target[prop];
    },
  });
}

const IS_CHROME = !browser.sidebarAction;
const PLATFORM = {
  chrome: IS_CHROME,
  yandexLyrics: true,       // перехват LRC-файлов плеера: Firefox — webRequest, Chrome — хук fetch
  albumYear: true,          // год альбома: Firefox — webRequest, Chrome — хук fetch
  timings: true,            // сбор звука и Whisper
  offscreen: IS_CHROME,     // в Chrome расчёт Whisper идёт в offscreen-документе
};

// Кнопка на панели инструментов: в Firefox переключает боковую панель,
// в Chrome открывает sidePanel (отдельной команды «переключить» там нет)
function openTextPanel(tab) {
  if (browser.sidebarAction) {
    browser.sidebarAction.toggle();
    return Promise.resolve();
  }
  if (browser.sidePanel && browser.sidePanel.open && tab && tab.windowId !== undefined) {
    return browser.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
  return Promise.resolve();
}
