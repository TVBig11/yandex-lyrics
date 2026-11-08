// chat.deepseek.com в фоновой вкладке.
//
// 1. Chrome полностью останавливает requestAnimationFrame в скрытой вкладке, а сайт рисует
//    потоковый ответ именно через него (таймеры при этом продолжают идти — проверено).
//    Поэтому подменяем rAF на таймер и сообщаем странице, что она видима.
// 2. Сайт не монтирует сообщение в разметку, пока вкладка не показана, поэтому текст готового
//    ответа отдаём из его же API (/api/v0/chat/history_messages) по запросу от content script.
//    Этому API нужен заголовок Authorization: Bearer, поэтому перехватываем его из запросов
//    самой страницы (и запасной путь — из localStorage).
(() => {
  const CONTENT_SRC = 'yandex-lyrics-deepseek';
  const PAGE_SRC = 'yandex-lyrics-deepseek-page';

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

  // --- Авторизация: запоминаем заголовок из запросов самой страницы ---

  let authHeader = '';

  function rememberAuth(headers) {
    if (!headers) return;
    try {
      if (typeof headers.get === 'function') {
        const value = headers.get('authorization');
        if (value) authHeader = String(value);
        return;
      }
      if (Array.isArray(headers)) {
        for (const pair of headers) {
          if (Array.isArray(pair) && String(pair[0]).toLowerCase() === 'authorization' && pair[1]) {
            authHeader = String(pair[1]);
          }
        }
        return;
      }
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization' && headers[name]) authHeader = String(headers[name]);
      }
    } catch {
      // не разобрали заголовки — не страшно
    }
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        if (init && init.headers) rememberAuth(init.headers);
        if (input && typeof input === 'object' && input.headers) rememberAuth(input.headers);
      } catch {
        // не мешаем запросу
      }
      return nativeFetch.apply(this, arguments);
    };
  }

  try {
    const nativeSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      try {
        if (String(name).toLowerCase() === 'authorization' && value) authHeader = String(value);
      } catch {
        // не мешаем запросу
      }
      return nativeSetHeader.apply(this, arguments);
    };
  } catch {
    // страница может не дать переопределить
  }

  // Запасной путь: токен может лежать в localStorage
  function tokenFromStorage() {
    for (const key of ['userToken', '__appKit_userInfo']) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        if (raw.startsWith('{')) {
          const parsed = JSON.parse(raw);
          const value = parsed.token || parsed.value || (parsed.token && parsed.token.value);
          if (typeof value === 'string' && value) return value;
        } else if (raw.startsWith('"')) {
          return JSON.parse(raw);
        } else if (raw.length > 20) {
          return raw;
        }
      } catch {
        // ключ не наш — идём дальше
      }
    }
    return '';
  }

  // --- Текст готового ответа из API сайта ---

  // Последнее сообщение ассистента: у него fragments[], у фрагментов поле content.
  // Фрагменты типа RESPONSE — сам ответ, THINK — рассуждения модели.
  function lastAnswerText(json) {
    const data = json && json.data && json.data.biz_data;
    const messages = (data && data.chat_messages) || [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message || String(message.role || '').toUpperCase() !== 'ASSISTANT') continue;
      const fragments = Array.isArray(message.fragments) ? message.fragments : [];
      const responses = fragments.filter((f) => f && f.type === 'RESPONSE'
        && typeof f.content === 'string' && f.content.trim());
      if (responses.length) return responses[responses.length - 1].content.trim();
      const anyContent = fragments.filter((f) => f && typeof f.content === 'string' && f.content.trim());
      if (anyContent.length) return anyContent[anyContent.length - 1].content.trim();
      if (typeof message.content === 'string' && message.content.trim()) return message.content.trim();
    }
    return '';
  }

  async function fetchAnswer() {
    const match = location.pathname.match(/\/a\/chat\/s\/([^/?#]+)/);
    if (!match) return { error: 'в адресе нет идентификатора чата' };

    const headers = { accept: 'application/json' };
    const auth = authHeader || (tokenFromStorage() ? 'Bearer ' + tokenFromStorage() : '');
    if (auth) headers.authorization = auth;

    const url = '/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(match[1]);
    const res = await fetch(url, { credentials: 'include', headers });
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 160).replace(/\s+/g, ' '); } catch { /* пусто */ }
      return { error: `ответ ${res.status}${body ? ': ' + body : ''}${auth ? '' : ' (без токена)'}` };
    }
    const text = lastAnswerText(await res.json());
    return text ? { text } : { error: 'в истории нет ответа ассистента' };
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== CONTENT_SRC || data.kind !== 'answer-request') return;
    let reply;
    try {
      reply = await fetchAnswer();
    } catch (e) {
      reply = { error: String((e && e.message) || e) };
    }
    window.postMessage({ source: PAGE_SRC, kind: 'answer', id: data.id, ...reply }, '*');
  });
})();
