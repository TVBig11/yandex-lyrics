// chat.deepseek.com в фоновой вкладке: Chrome полностью останавливает requestAnimationFrame,
// а сайт рисует потоковый ответ именно через него (таймеры при этом продолжают идти — проверено).
// Поэтому в этой вкладке подменяем rAF на таймер и сообщаем странице, что она видима.
(() => {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCaf = window.cancelAnimationFrame.bind(window);
  const FALLBACK_MS = 100; // в фоновой вкладке Chrome всё равно не чаще раза в секунду

  // Настоящее состояние видимости: document.hidden мы ниже подменяем, а решать по нему нельзя
  const realHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
  const isHidden = () => (realHidden ? realHidden.call(document) : document.hidden);

  window.requestAnimationFrame = function (callback) {
    if (!isHidden()) return nativeRaf(callback);
    return setTimeout(() => callback(performance.now()), FALLBACK_MS);
  };

  window.cancelAnimationFrame = function (handle) {
    clearTimeout(handle);
    nativeCaf(handle);
  };

  // Интерфейс перестаёт обновляться, пока считает вкладку скрытой, — говорим, что она видима
  try {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  } catch {
    // страница может запретить — тогда работает хотя бы подмена rAF
  }
})();
