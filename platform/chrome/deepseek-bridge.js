// chat.deepseek.com в фоновой вкладке.
//
// 1. Chrome полностью останавливает requestAnimationFrame в скрытой вкладке, а сайт рисует
//    потоковый ответ именно через него (таймеры при этом продолжают идти — проверено).
//    Поэтому подменяем rAF на таймер и сообщаем странице, что она видима.
// 2. Сайт не монтирует сообщение в разметку, пока вкладка не показана, поэтому текст готового
//    ответа отдаём странице из её же API (/api/v0/chat/history_messages) — по запросу
//    от content script, через тот же postMessage.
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
    if (!match) return { error: 'нет идентификатора чата в адресе' };
    const url = '/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(match[1]);
    const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
    if (!res.ok) return { error: 'ответ ' + res.status };
    const text = lastAnswerText(await res.json());
    return text ? { text } : { error: 'в истории нет ответа' };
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
