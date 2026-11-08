// Связующее звено Chrome-версии: принимает данные от page-bridge.js (мир страницы)
// и передаёт их фоновому скрипту, а команды фона — обратно в страницу. Здесь же — порт
// управления режимом «Текст» плеера: без него плеер не станет загружать текст с таймингами.
(() => {
  const PAGE = 'yandex-lyrics-page';
  const EXT = 'yandex-lyrics';

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // --- Режим «Текст» плеера ---
  // Плеер загружает текст с таймингами, только когда открыт «Текст» (кнопка «Включить
  // текстомузыку»; она открывает полноэкранный плеер с текстом). По команде фона ненадолго
  // открываем его и прячем на это время: если плеер уже развёрнут — только панель текста,
  // иначе — весь полноэкранный плеер, который откроется вместе с текстом.
  const LYRICS_BUTTON_SELECTOR = 'button[aria-label*="текстомузык" i]';
  const FULLSCREEN_BUTTON_SELECTOR = 'button[aria-label="Плеер на весь экран"]';
  const HIDE_STYLE_ID = 'yandex-lyrics-ext-hide';
  const HIDE_RULE = '{ opacity: 0 !important; pointer-events: none !important; transition: none !important; animation: none !important; }';
  // Через сколько после закрытия «Текста» снимать невидимость: даём доиграть анимации
  const UNHIDE_DELAY_MS = 700;
  const CLOSE_ATTEMPTS = 3;

  let lyricsOp = null; // { fullscreenBefore, log, started } — «Текст» открыт нами

  function isShown(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function lyricsButtons() {
    return Array.from(document.querySelectorAll(LYRICS_BUTTON_SELECTOR));
  }

  function pickButton(buttons) {
    return buttons.find(isShown) || buttons[0] || null;
  }

  // Открыт ли «Текст» — по состоянию кнопок. Элементы SyncLyrics для этого не годятся:
  // плеер может оставлять их в разметке и после закрытия.
  function lyricsPanelOpen() {
    return lyricsButtons().some((b) => b.getAttribute('aria-pressed') === 'true');
  }

  // Состояние кнопок «Текст» для журнала: «нажата»/«не нажата», «видна»/«скрыта»
  function buttonsState() {
    return lyricsButtons()
      .map((b) => (b.getAttribute('aria-pressed') === 'true' ? 'нажата' : 'не нажата') + (isShown(b) ? '' : ' (скрыта)'))
      .join(', ');
  }

  // Развёрнут ли плеер на весь экран: его элемент занимает почти всё окно
  function fullscreenShown() {
    for (const el of document.querySelectorAll('[class*="FullscreenPlayer"]')) {
      const r = el.getBoundingClientRect();
      if (r.top <= 60 && r.bottom >= innerHeight - 60 && r.width >= innerWidth * 0.8 && isShown(el)) return true;
    }
    return false;
  }

  // Скрываем панель/плеер на время загрузки текста, чтобы это не было видно
  function setHidden(what) {
    const existing = document.getElementById(HIDE_STYLE_ID);
    if (existing) existing.remove();
    if (!what) return;
    const style = document.createElement('style');
    style.id = HIDE_STYLE_ID;
    style.textContent = (what === 'lyrics'
      ? '[class*="SyncLyrics"]'
      : '[class*="FullscreenPlayer"], [class*="SyncLyrics"]') + ' ' + HIDE_RULE;
    (document.head || document.documentElement).append(style);
  }

  function lyricsStep(text) {
    if (!lyricsOp) return;
    lyricsOp.log.push(((Date.now() - lyricsOp.started) / 1000).toFixed(1) + ' с: ' + text);
  }

  function reportLyricsOp() {
    if (!lyricsOp) return;
    browser.runtime.sendMessage({ type: 'lyrics-ui-debug', info: { log: lyricsOp.log } }).catch(() => {});
  }

  function openLyrics() {
    const buttons = lyricsButtons();
    const btn = pickButton(buttons);
    if (!btn) return 'no-button';
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return 'disabled';
    if (lyricsPanelOpen()) return 'already-open';

    const fullscreenBefore = fullscreenShown();
    lyricsOp = { fullscreenBefore, log: [], started: Date.now() };
    lyricsStep(`кнопок «Текст»: ${buttons.length}, на весь экран: ${fullscreenBefore ? 'да' : 'нет'}`);
    setHidden(fullscreenBefore ? 'lyrics' : 'player');
    btn.click();
    lyricsStep('нажал «Текст»');
    setTimeout(() => lyricsStep('через 0,5 с кнопки: ' + buttonsState()), 500);
    return 'opened';
  }

  async function closeLyrics() {
    if (!lyricsOp) return;
    const op = lyricsOp;
    lyricsStep('кнопки перед закрытием: ' + buttonsState());
    for (let attempt = 1; attempt <= CLOSE_ATTEMPTS && lyricsPanelOpen(); attempt++) {
      // Нажимаем только нажатую кнопку: лишнее нажатие на ненажатую снова открыло бы текст
      const btn = pickButton(lyricsButtons().filter((b) => b.getAttribute('aria-pressed') === 'true'));
      if (!btn) break;
      btn.click();
      await sleep(500);
      lyricsStep(`закрываю «Текст», попытка ${attempt}; кнопки: ${buttonsState()}`);
    }
    lyricsStep(lyricsPanelOpen() ? 'панель текста закрыть не удалось' : 'панель текста закрыта');

    await sleep(UNHIDE_DELAY_MS);
    // Возвращаем режим, который был до нас: на весь экран или обычный
    const fullscreenNow = fullscreenShown();
    if (op.fullscreenBefore && !fullscreenNow) {
      const btn = document.querySelector(FULLSCREEN_BUTTON_SELECTOR);
      if (btn) btn.click();
      lyricsStep(btn ? 'снова разворачиваю плеер на весь экран' : 'кнопка «Плеер на весь экран» не найдена');
      await sleep(300);
    } else if (!op.fullscreenBefore && fullscreenNow) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      lyricsStep('сворачиваю полноэкранный плеер (Esc)');
      await sleep(300);
    }
    setHidden(null);
    lyricsStep('готово');
    reportLyricsOp();
    if (lyricsOp === op) lyricsOp = null;
  }

  // --- Обмен с фоном ---

  let lastTrack = '';
  let lastPosition = null;

  const toPage = (message) => window.postMessage({ source: EXT, kind: 'command', ...message }, '*');

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE) return;

    if (data.kind === 'state') {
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
      if (json !== lastTrack) {
        lastTrack = json;
        browser.runtime.sendMessage({ type: 'now-playing', track: data.track }).catch(() => {});
      }
      return;
    }

    // Перехваченные ответы плеера — дальше их разбирает фон
    const forward = {
      'ym-lyrics': { type: 'ym-lyrics', trackId: data.trackId, text: data.text },
      'ym-no-lyrics': { type: 'ym-no-lyrics', trackId: data.trackId },
      'ym-link': { type: 'ym-link', trackId: data.trackId },
      'ym-request': { type: 'ym-request', trackId: data.trackId },
      'ym-tracks': { type: 'ym-tracks', tracks: data.tracks },
    }[data.kind];
    if (forward) browser.runtime.sendMessage(forward).catch(() => {});
  });

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'hold') toPage({ command: 'hold', key: msg.key });
    else if (msg.type === 'release') toPage({ command: 'release', key: msg.key });
    // Панель открыли на паузе — пришлём позицию ещё раз
    else if (msg.type === 'get-position') {
      lastPosition = null;
      toPage({ command: 'position' });
    }
    // Ненадолго открыть «Текст» плеера, чтобы он загрузил текст с таймингами
    else if (msg.type === 'ym-open') {
      sendResponse({ result: openLyrics() });
      return false;
    } else if (msg.type === 'ym-close') {
      closeLyrics();
    }
  });
})();
