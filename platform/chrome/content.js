// Связующее звено Chrome-версии: принимает состояние от page-bridge.js (мир страницы)
// и передаёт его фоновому скрипту, а команды фона — обратно в страницу.
(() => {
  const PAGE = 'yandex-lyrics-page';
  const EXT = 'yandex-lyrics';

  let lastTrack = '';
  let lastPosition = null;

  const toPage = (message) => window.postMessage({ source: EXT, kind: 'command', ...message }, '*');

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE || data.kind !== 'state') return;

    // Позиция — панели, для подсветки строк (на паузе повторно не шлём)
    if (data.pos && data.key) {
      const last = lastPosition;
      const unchanged = last && !data.pos.playing && !last.playing
        && Math.abs(last.position - data.pos.position) < 0.05;
      if (!unchanged) {
        lastPosition = data.pos;
        browser.runtime.sendMessage({ type: 'position', key: data.key, ...data.pos, at: Date.now() })
          .catch(() => {});
      }
    }

    const json = JSON.stringify(data.track);
    if (json === lastTrack) return;
    lastTrack = json;
    browser.runtime.sendMessage({ type: 'now-playing', track: data.track }).catch(() => {});
  });

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'hold') toPage({ command: 'hold', key: msg.key });
    else if (msg.type === 'release') toPage({ command: 'release', key: msg.key });
    // Панель открыли на паузе — пришлём позицию ещё раз
    else if (msg.type === 'get-position') {
      lastPosition = null;
      toPage({ command: 'position' });
    }
    // Перехвата текста Яндекса в Chrome пока нет — отвечаем, что кнопка недоступна
    else if (msg.type === 'ym-open') {
      sendResponse({ result: 'disabled' });
      return false;
    }
  });
})();
