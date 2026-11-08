// Работает на странице chat.deepseek.com во вкладке, которую открыло расширение.
// По команде фонового скрипта вводит запрос в чат, ждёт, пока DeepSeek допишет ответ,
// и возвращает его текст.
//
// Селекторы взяты из deepseek_web_client.py (проект «Библиотека Шипунова», сентябрь 2026):
// .ds-button--primary, .ds-toggle-button и .ds-assistant-message-main-content — собственные
// классы компонентов DeepSeek, они переживают перевыпуски сайта лучше хешированных имён.
// При серьёзной переделке интерфейса их придётся обновить.
(() => {
  // По этому номеру фоновый скрипт отличает свежезагруженную страницу от старой
  const instanceId = Math.random().toString(36).slice(2);

  // Во время генерации кнопка отправки показывает квадратик «стоп»; это начало его пути в SVG
  const STOP_ICON_MARKER = 'M2 4.88';
  const ANSWER_TIMEOUT_MS = 180000;
  // Ответ считается законченным, если его текст столько времени не менялся
  const STABLE_MS = 5000;
  const MAX_CONTINUE_CLICKS = 2;
  // Сколько раз просить фон показать вкладку DeepSeek, если ответ готов, а текста в разметке нет
  const MAX_WAKES = 2;
  // Сколько раз спрашивать текст у API сайта, прежде чем показывать вкладку
  const MAX_API_ATTEMPTS = 4;

  const DEEP_THINK_RE = /Глубокое мышление|DeepThink/i;
  const SEARCH_RE = /Поиск|Search/i;
  const CONTINUE_RE = /^\s*(Continue|Продолжить)\s*$/i;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(check, timeoutMs, stepMs = 500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await sleep(stepMs);
    }
    return null;
  }

  function isLoginPage() {
    return /sign_in|login/i.test(location.pathname) || Boolean(document.querySelector('input[type="password"]'));
  }

  function textarea() {
    return document.querySelector('textarea');
  }

  // Кнопку отправки ищем рядом с полем ввода, поднимаясь от него вверх
  function sendButton() {
    let el = textarea();
    for (let up = 0; up < 8 && el; up++, el = el.parentElement) {
      const btn = el.querySelector('.ds-button--primary');
      if (btn) return btn;
    }
    return document.querySelector('.ds-button--primary');
  }

  function isDisabled(btn) {
    return /disabled/.test(btn.className) || btn.getAttribute('aria-disabled') === 'true' || btn.disabled;
  }

  function isGenerating() {
    const btn = sendButton();
    return Boolean(btn && btn.innerHTML.includes(STOP_ICON_MARKER));
  }

  function answerElements() {
    const main = document.querySelectorAll('.ds-assistant-message-main-content');
    return main.length ? main : document.querySelectorAll('.ds-markdown');
  }

  function lastAnswerText() {
    const all = answerElements();
    const el = all[all.length - 1];
    return el ? (el.innerText || el.textContent || '').trim() : '';
  }

  // Ответ DeepSeek по нашему запросу — JSON-объект, поэтому закрывающая скобка в конце
  // текста означает, что он дописан
  const looksComplete = (text) => /\}\s*(```)?\s*$/.test(text);

  function continueButton() {
    return Array.from(document.querySelectorAll('.ds-button, button, [role="button"]'))
      .find((el) => CONTINUE_RE.test(el.textContent)) || null;
  }

  // Включает или выключает переключатель под полем ввода («Глубокое мышление», «Поиск»)
  function setToggle(re, wanted) {
    const btn = Array.from(document.querySelectorAll('.ds-toggle-button')).find((el) => re.test(el.textContent));
    if (btn && /selected/.test(btn.className) !== wanted) btn.click();
  }

  function typeText(field, text) {
    field.focus();
    field.select();
    document.execCommand('insertText', false, text);
    if (field.value !== text) {
      // Запасной путь: из content script присваивание value идёт в обход обёртки React,
      // поэтому React заметит изменение по событию input
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  // Текст готового ответа через API сайта: работает, даже если сообщение не отрисовано.
  // Мост в мире страницы (deepseek-bridge.js) делает запрос со своими куками и отвечает сюда.
  function askBridgeForAnswer(timeoutMs) {
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      let finished = false;
      const finish = (result) => {
        if (finished) return;
        finished = true;
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(result);
      };
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== 'yandex-lyrics-deepseek-page' || data.kind !== 'answer' || data.id !== id) return;
        finish({ text: typeof data.text === 'string' ? data.text : '', error: data.error || '' });
      };
      const timer = setTimeout(() => finish({ text: '', error: 'страница не ответила' }), timeoutMs);
      window.addEventListener('message', onMessage);
      window.postMessage({ source: 'yandex-lyrics-deepseek', kind: 'answer-request', id }, '*');
    });
  }

  function fail(code, error) {
    return { ok: false, code, error };
  }

  // Диагностика для «Диагностики» панели: посекундно, что происходит с ответом
  const samples = [];
  function sample(extra) {
    if (samples.length >= 40) samples.shift();
    samples.push({
      t: Math.round((Date.now() - (sample.startedAt || Date.now())) / 1000),
      len: (typeof sample.lastText === 'string' ? sample.lastText.length : 0),
      gen: isGenerating() ? 1 : 0,
      ...extra,
    });
  }
  function reportDebug(extra) {
    browser.runtime.sendMessage({
      type: 'deepseek-debug',
      info: { title: document.title, url: location.href, ...extra, samples: samples.slice() },
    }).catch(() => {});
  }

  async function ask(prompt, search) {
    samples.length = 0;
    sample.startedAt = Date.now();
    sample.lastText = '';
    if (isLoginPage()) return fail('login', 'Нужно войти в DeepSeek: откройте chat.deepseek.com в Firefox и выполните вход.');
    const field = await waitFor(textarea, 20000);
    if (!field) {
      reportDebug({ stage: 'no-textarea' });
      return fail('ui', 'На странице DeepSeek не найдено поле ввода.');
    }

    // Глубокое мышление для перевода не нужно и сильно замедляет ответ;
    // поиск в интернете включаем, только когда ищем сам текст песни
    setToggle(DEEP_THINK_RE, false);
    setToggle(SEARCH_RE, search);
    await sleep(300);

    const before = answerElements().length;
    typeText(field, prompt);

    const btn = await waitFor(() => {
      const b = sendButton();
      return b && !isDisabled(b) ? b : null;
    }, 10000, 300);
    if (!btn) {
      reportDebug({ stage: 'no-send-button' });
      return fail('ui', 'Кнопка отправки в DeepSeek не стала активной.');
    }
    btn.click();
    sample({ stage: 'sent' });

    const started = await waitFor(() => isGenerating() || answerElements().length > before, 15000);
    if (!started) {
      reportDebug({ stage: 'not-started' });
      return fail('ui', 'Запрос не отправился: DeepSeek не начал отвечать.');
    }
    sample({ stage: 'started' });

    const deadline = Date.now() + ANSWER_TIMEOUT_MS;
    let lastText = '';
    let stableSince = Date.now();
    let continueClicks = 0;
    let emptySince = null;
    let wakes = 0;
    let apiAttempts = 0;
    while (Date.now() < deadline) {
      await sleep(1000);

      // DeepSeek иногда обрывает длинный ответ и предлагает «Продолжить»
      const cont = !isGenerating() && continueButton();
      if (cont && continueClicks < MAX_CONTINUE_CLICKS) {
        continueClicks++;
        cont.click();
        stableSince = Date.now();
        sample({ stage: 'continue' });
        continue;
      }

      let text = answerElements().length > before ? lastAnswerText() : '';

      // Ответ готов, а текста в разметке нет: в скрытой вкладке сайт не монтирует сообщение.
      // Спрашиваем текст у API сайта — вкладку показывать не нужно. Если ответ в API уже
      // дописан (наш запрос всегда ждёт JSON), сразу возвращаем его.
      if (!text && !isGenerating() && document.hidden) {
        if (emptySince === null) emptySince = Date.now();
        if (Date.now() - emptySince >= 1000 && apiAttempts < MAX_API_ATTEMPTS) {
          apiAttempts++;
          sample({ stage: 'ask-api', hidden: 1 });
          const api = await askBridgeForAnswer(8000);
          if (api.text) {
            sample({ stage: 'api-ok', hidden: 1 });
            if (looksComplete(api.text) || apiAttempts >= MAX_API_ATTEMPTS) {
              sample.lastText = api.text;
              sample({ stage: 'done', hidden: 1 });
              reportDebug({ stage: 'done', answerChars: api.text.length });
              return { ok: true, text: api.text };
            }
            // Ответ в истории ещё не дописан — запомним и спросим ещё раз
            lastText = api.text;
            stableSince = Date.now();
          } else {
            sample({ stage: 'api-empty', hidden: 1, apiError: api.error });
          }
        }
        // Показываем вкладку только если текста нет совсем
        if (!text && !lastText && Date.now() - emptySince >= 1500 && wakes < MAX_WAKES) {
          wakes++;
          sample({ stage: 'wake', hidden: 1 });
          await browser.runtime.sendMessage({ type: 'deepseek-wake' }).catch(() => {});
          await sleep(1200);
          text = answerElements().length > before ? lastAnswerText() : '';
          emptySince = null;
        }
      } else if (text) {
        emptySince = null;
      }

      if (text !== lastText) {
        lastText = text;
        stableSince = Date.now();
      } else if (text && Date.now() - stableSince >= STABLE_MS && (looksComplete(text) || !isGenerating())) {
        // Ждём и неподвижности текста, и признака конца: кнопка «стоп» может исчезнуть раньше,
        // а JSON-ответ должен дойти до закрывающей скобки
        sample.lastText = lastText;
        sample({ stage: 'done', hidden: document.hidden ? 1 : 0 });
        reportDebug({ stage: 'done', answerChars: text.length });
        return { ok: true, text };
      }
      sample.lastText = lastText;
      sample({ stage: 'wait', hidden: document.hidden ? 1 : 0 });
    }
    reportDebug({ stage: 'timeout', answerChars: lastText.length });
    const generated = samples.filter((s) => s.gen).length;
    const maxLen = samples.reduce((max, s) => Math.max(max, s.len), 0);
    return fail('timeout', `DeepSeek не закончил отвечать за 3 минуты: максимум ${maxLen} симв. ответа, `
      + `генерация ${generated} с — подробности в «Диагностике» (deepseekDebug).`);
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'deepseek-ping') {
      return Promise.resolve({ instanceId, ready: Boolean(textarea()), login: isLoginPage() });
    }
    if (msg.type === 'deepseek-ask') return ask(msg.prompt, Boolean(msg.search));
  });
})();
