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

  // --- Сбор звука и расшифровка (для будущих таймингов) ---
  // Данные берутся из MediaSource в мире страницы (page-bridge.js), здесь только управление
  // перемоткой и расшифровка скопированного fMP4 в PCM.

  const COLLECT_END_SLACK_S = 1;
  const COLLECT_STEP_TIMEOUT_MS = 8000;
  const COLLECT_SETTLE_MS = 1200;
  const COLLECT_MAX_STEPS = 200;
  const COLLECT_MAX_MS = 6 * 60 * 1000;

  let pageCounter = 0;
  const pageWaiters = new Map();

  const postCommand = (command, params = {}) => window.postMessage({
    source: EXT, kind: 'command', command, ...params,
  }, '*');

  // Вопрос миру страницы с ответом по id (collect-state, collect-bytes)
  function askPage(command, params = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
      const id = 'q' + (++pageCounter);
      const timer = setTimeout(() => {
        pageWaiters.delete(id);
        resolve(null);
      }, timeoutMs);
      pageWaiters.set(id, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      window.postMessage({ source: EXT, kind: 'command', command, id, ...params }, '*');
    });
  }

  async function decodeAudio(bytes) {
    const started = performance.now();
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const ctx = new OfflineAudioContext(1, 1, 44100);
    const audio = await ctx.decodeAudioData(buffer);
    const data = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / 20000));
    let sum = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += step, n++) sum += data[i] * data[i];
    return {
      decodedSeconds: Number(audio.duration.toFixed(1)),
      sampleRate: audio.sampleRate,
      channels: audio.numberOfChannels,
      rms: Number(Math.sqrt(sum / Math.max(1, n)).toFixed(4)),
      decodeMs: Math.round(performance.now() - started),
    };
  }

  // Собираем трек, перематывая его на паузе: плеер подкачивает сегменты, их и считаем
  async function collectTrack() {
    const started = performance.now();
    const firstReply = await askPage('collect-state');
    const first = firstReply && firstReply.state;
    if (!first) return { ok: false, error: 'страница не ответила' };
    // Сегменты есть — собираем их, даже если элемент числится «прямым файлом»:
    // плеер может держать MediaSource отдельно от src
    const hasSegments = first.coverage && first.coverage.count > 0;
    if (first.mode !== 'MediaSource' && !hasSegments) return { ok: false, error: 'трек играет не через MediaSource' };
    if (!first.paused) return { ok: false, error: 'сначала поставьте трек на паузу' };
    if (!first.duration) return { ok: false, error: 'неизвестна длительность трека' };

    // Собираем только буферы не старее текущего, чтобы не смешать с предыдущими треками
    const fromId = first.lastId || 0;
    let cov = (first.coverage && first.coverage.count > 0)
      ? first.coverage
      : { until: 0, total: 0, gaps: 0, count: 0 };
    let steps = 0;
    let stuck = 0;
    let stopReason = 'собран до конца';

    while (cov.until < first.duration - COLLECT_END_SLACK_S) {
      if (steps >= COLLECT_MAX_STEPS || performance.now() - started > COLLECT_MAX_MS) {
        stopReason = 'превышен лимит шагов или времени';
        break;
      }
      steps++;
      const target = Math.min(cov.until + 0.5, first.duration - COLLECT_END_SLACK_S);
      postCommand('seek', { time: target });
      const fromUntil = cov.until;
      const stepStarted = performance.now();
      let grown = false;
      let lastGrowth = 0;
      while (performance.now() - stepStarted < COLLECT_STEP_TIMEOUT_MS) {
        await sleep(100);
        const reply = await askPage('collect-state', { fromId }, 3000);
        const state = reply && reply.state;
        if (!state) break;
        // Плеер после перемотки может сам включить звук — снова ставим паузу
        if (!state.paused) postCommand('pause');
        if (state.coverage && state.coverage.until > cov.until + 0.01) {
          cov = state.coverage;
          lastGrowth = performance.now();
          if (cov.until > fromUntil + 1) grown = true;
        }
        if (grown && performance.now() - lastGrowth >= COLLECT_SETTLE_MS) break;
      }
      if (grown) stuck = 0;
      else if (++stuck >= 2) {
        stopReason = 'плеер перестал подкачивать';
        break;
      }
    }

    postCommand('pause');
    const bytesReply = await askPage('collect-bytes', { fromId }, 30000);
    const bytes = bytesReply && bytesReply.bytes;
    const result = {
      steps,
      tookMs: Math.round(performance.now() - started),
      trackSeconds: first.duration,
      collectedUntil: cov.until,
      collectedSeconds: cov.total,
      gaps: cov.gaps,
      segments: cov.count,
      buffersUsed: first.buffers,
      stopReason,
    };
    if (!bytes || !bytes.length) return { ...result, ok: false, error: 'не удалось собрать звук' };
    return { ...result, ok: true, bytes };
  }

  // Разведка из панели: собрать и сразу расшифровать, без сохранения
  async function runSeekCollect() {
    const collected = await collectTrack();
    if (!collected.ok) return collected;
    const { bytes, ...meta } = collected;
    meta.input = (bytes.length / 1048576).toFixed(2) + ' МБ';
    try {
      return { ...meta, ok: true, ...(await decodeAudio(bytes)) };
    } catch (e) {
      return { ...meta, ok: false, error: String((e && e.name ? e.name + ': ' : '') + ((e && e.message) || e)) };
    }
  }

  // Ключ расшифровки в hex → байты
  function hexToBytes(hex) {
    const clean = String(hex || '').trim();
    if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2) return null;
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  // Поток encraw у Яндекса — AES-CTR с нулевым счётчиком; ключ приходит в get-file-info
  async function decryptEncraw(bytes, hexKey) {
    const keyBytes = hexToBytes(hexKey);
    if (!keyBytes || ![16, 24, 32].includes(keyBytes.length)) {
      throw new Error('ключ неверной длины');
    }
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter: new Uint8Array(16), length: 128 },
      key,
      bytes,
    );
    return new Uint8Array(plain);
  }

  // Похоже ли, что пришли не звук, а шифр: у MP4 в начале ftyp/moov/mdat, у ADTS — синхробайт
  function looksEncrypted(bytes) {
    if (!bytes || bytes.length < 12) return true;
    const tag = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'styp'].includes(tag)) return false;
    if (bytes[0] === 0xFF && (bytes[1] & 0xF0) === 0xF0) return false; // ADTS (AAC)
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return false; // ID3
    return true;
  }

  // Тип потока в адресе: raw — обычный файл, crypt — зашифрованный
  function streamKind(src) {
    const url = String(src || '');
    if (url.includes('/music-v2/raw/')) return 'raw';
    if (url.includes('/music-v2/crypt/')) return 'crypt';
    if (url.startsWith('blob:')) return 'blob';
    return 'другой';
  }

  // Ненадолго запускаем трек с начала: плеер может заново запросить файл у API
  async function retrySource() {
    postCommand('seek', { time: 0 });
    postCommand('play');
    await sleep(1500);
    postCommand('pause');
    await sleep(300);
    const again = await askPage('collect-state');
    return again && again.state ? again.state.audio : null;
  }

  // Сбор звука по кнопке «Тайминги»: пауза, в начало, затем весь трек
  async function collectForTimings() {
    const reply = await askPage('collect-state');
    const state = reply && reply.state;
    if (!state) return { ok: false, error: 'плеер ещё не запускал трек' };
    postCommand('pause');
    const kind = streamKind(state.src);
    const hasSegments = Boolean(state.coverage && state.coverage.count > 0);
    const mseAttempt = state.mode === 'MediaSource' || hasSegments;

    if (mseAttempt) {
      postCommand('seek', { time: 0 });
      await sleep(500);
      postCommand('pause');
      const collected = await collectTrack();
      if (collected.ok && collected.collectedUntil >= collected.trackSeconds - COLLECT_END_SLACK_S) {
        return {
          ok: true,
          mode: 'MediaSource',
          bytesBase64: bytesToBase64(collected.bytes),
          bytesLength: collected.bytes.length,
          info: `сегментов MediaSource: ${collected.segments}`,
        };
      }
      // Сегментов не собралось — если есть прямой адрес, пробуем его ниже
      if (!state.src) {
        return { ok: false, error: 'не удалось собрать трек: ' + (collected.error || 'сегменты не собраны') };
      }
    }

    // Прямой файл: пробуем скачать и расшифровать сами. Яндекс отдаёт encraw-поток
    // (AES-128-CTR с нулевым счётчиком), а ключ приходит в ответе get-file-info —
    // его перехватывает page-bridge.
    if (state.src) {
      let sourceReply = state.audio || await askPage('audio-source');
      let source = sourceReply && sourceReply.source;
      let origin = 'источник: сразу';
      let note = '';
      if (sourceReply) {
        const trackNote = sourceReply.currentTrackId ? `, трек ${sourceReply.currentTrackId}` : ', трек ?';
        note = sourceReply.count
          ? `${sourceReply.endpoint}: вариантов ${sourceReply.count}, ключ ${sourceReply.hasKey ? 'есть' : 'нет'}${trackNote}`
          : `${sourceReply.endpoint || 'источник'}: данных нет${trackNote}`;
      } else {
        note = 'страница не ответила на запрос источника';
      }
      // Какие адреса потоков видела страница — чтобы понять, куда ходит плеер
      if (sourceReply && sourceReply.seen && sourceReply.seen.length) {
        note += ' · запросы: '
          + sourceReply.seen.slice(0, 3).map((u) => String(u).slice(0, 120)).join(' | ');
      }
      if (sourceReply && sourceReply.raw && sourceReply.raw.length) {
        note += ` · raw-адресов: ${sourceReply.raw.length}`;
      }

      // Ключа нет — пробуем заставить плеер заново сходить за файлом: короткий
      // запуск с начала иногда вызывает новый запрос get-file-info
      if (!source || !source.key) {
        const retried = await retrySource();
        if (retried && retried.source && retried.source.key) {
          sourceReply = retried;
          source = retried.source;
          origin = 'источник: после перезапуска';
          note = `после перезапуска: ${retried.endpoint}, ключ есть`
            + (retried.currentTrackId ? `, трек ${retried.currentTrackId}` : '');
        } else {
          note += ' · перезапуск не помог';
        }
      }

      // Свой запрос get-file-info: не зависит от того, ходил ли плеер в API
      if ((!source || !source.key) && sourceReply && sourceReply.currentTrackId) {
        const self = await askPage('file-info-self', { trackId: sourceReply.currentTrackId }, 20000);
        if (self && self.info && self.info.url) {
          const selfFetched = await askPage('fetch-audio', { url: self.info.url }, 120000);
          const selfBytes = selfFetched && selfFetched.bytes;
          if (selfBytes && selfBytes.length) {
            if (!looksEncrypted(selfBytes)) {
              return {
                ok: true,
                mode: 'self',
                bytesBase64: bytesToBase64(selfBytes),
                bytesLength: selfBytes.length,
                info: `свой get-file-info: ${self.info.codec || '?'} raw, `
                  + `${(selfBytes.length / 1048576).toFixed(2)} МБ`,
              };
            }
            if (self.info.key) {
              try {
                const plain = await decryptEncraw(selfBytes, self.info.key);
                if (!looksEncrypted(plain)) {
                  return {
                    ok: true,
                    mode: 'self',
                    bytesBase64: bytesToBase64(plain),
                    bytesLength: plain.length,
                    info: `свой get-file-info: ${self.info.codec || '?'} расшифрован ключом`,
                  };
                }
              } catch {
                // попробуем другие пути
              }
            }
            note += ` · свой get-file-info: ${self.info.codec || '?'}, `
              + `${self.info.transport || '?'}, файл зашифрован`;
          } else {
            note += ' · свой get-file-info: файл не скачался';
          }
        } else {
          note += ' · свой get-file-info: '
            + (self ? (self.status || self.error || 'нет данных') : 'нет ответа');
        }
      }

      // Старый API: посмотреть, есть ли для трека ключ в download-info
      if ((!source || !source.key) && sourceReply && sourceReply.currentTrackId) {
        const info = await askPage('download-info', { trackId: sourceReply.currentTrackId }, 20000);
        const list = info && info.json && Array.isArray(info.json.result) ? info.json.result : null;
        if (list) {
          const withKey = list.filter((v) => v && v.key);
          note += ` · download-info: вариантов ${list.length}, ключ ${withKey.length ? 'есть' : 'нет'}`;
        } else {
          note += ' · download-info: '
            + (info ? (info.status || info.error || 'пусто') : 'нет ответа');
        }
      }

      // Сначала файл из get-file-info: он точно того кодека, для которого выдан ключ
      if (source && source.key) {
        const srcFetched = await askPage('fetch-audio', { url: source.url }, 120000);
        const encrypted = srcFetched && srcFetched.bytes;
        if (encrypted && encrypted.length) {
          try {
            const plain = await decryptEncraw(encrypted, source.key);
            if (!looksEncrypted(plain)) {
              return {
                ok: true,
                mode: 'direct',
                bytesBase64: bytesToBase64(plain),
                bytesLength: plain.length,
                info: `${origin}, поток ${source.codec || kind} расшифрован ключом `
                  + `(${(plain.length / 1048576).toFixed(2)} МБ)`,
              };
            }
            note += ', после расшифровки не звук';
          } catch (e) {
            note += ', расшифровка: ' + String((e && e.message) || e);
          }
        } else {
          note += ', файл источника не скачался';
        }
      }

      // Ключа нет, но страница качала raw-поток — пробуем его: он не зашифрован
      if ((!source || !source.key) && sourceReply && sourceReply.raw && sourceReply.raw.length) {
        for (const rawUrl of sourceReply.raw.slice(0, 3)) {
          const rawFetched = await askPage('fetch-audio', { url: rawUrl }, 120000);
          const rawBytes = rawFetched && rawFetched.bytes;
          if (rawBytes && rawBytes.length && !looksEncrypted(rawBytes)) {
            // Плеер предзагружает соседние треки: сверяем длительность, чтобы не взять чужой
            try {
              const decoded = await decodeAudio(rawBytes);
              const target = state.duration || 0;
              if (!target || Math.abs(decoded.decodedSeconds - target) <= 5) {
                return {
                  ok: true,
                  mode: 'raw',
                  bytesBase64: bytesToBase64(rawBytes),
                  bytesLength: rawBytes.length,
                  info: `raw-поток из запросов страницы `
                    + `(${(rawBytes.length / 1048576).toFixed(2)} МБ, ${decoded.decodedSeconds} с)`,
                };
              }
              note += ` · raw ${Math.round(decoded.decodedSeconds)} с ≠ ${target} с`;
            } catch {
              note += ' · raw не декодируется';
            }
          }
        }
        note += ' · raw-потоки не подошли';
      }

      // Ключа нет — возможно, поток отдаётся как raw (без шифрования): проверяем
      if (source && !source.key) {
        const rawFetched = await askPage('fetch-audio', { url: source.url }, 120000);
        const rawBytes = rawFetched && rawFetched.bytes;
        if (rawBytes && rawBytes.length && !looksEncrypted(rawBytes)) {
          return {
            ok: true,
            mode: 'direct',
            bytesBase64: bytesToBase64(rawBytes),
            bytesLength: rawBytes.length,
            info: `${origin}, поток ${source.codec || kind} (${source.transport || 'raw'}): `
              + `${(rawBytes.length / 1048576).toFixed(2)} МБ без шифрования`,
          };
        }
        if (rawBytes && rawBytes.length) note += ', поток без ключа тоже зашифрован';
      }

      // Или тот же поток, что играет плеер
      const fetched = await askPage('fetch-audio', { url: state.src }, 120000);
      const bytes = fetched && fetched.bytes;
      if (bytes && bytes.length && !looksEncrypted(bytes)) {
        return {
          ok: true,
          mode: 'direct',
          bytesBase64: bytesToBase64(bytes),
          bytesLength: bytes.length,
          info: `${origin}, скачала страница: ${(bytes.length / 1048576).toFixed(2)} МБ, поток ${kind}`,
        };
      }
      if (bytes && bytes.length) {
        const head = Array.from(bytes.slice(0, 12))
          .map((b) => b.toString(16).padStart(2, '0')).join(' ');
        note += ` · ${(fetched && fetched.contentType) || 'тип?'} · начало ${head}`;
        const hs = fetched && fetched.headers;
        if (hs) {
          const keys = Object.keys(hs).filter((key) => /key|crypt|sign/i.test(key));
          if (keys.length) {
            note += ' · заголовки: '
              + keys.map((key) => `${key}=${hs[key]}`).join(', ').slice(0, 200);
          }
        }
      }
      if (bytes && bytes.length && source && source.key) {
        try {
          const plain = await decryptEncraw(bytes, source.key);
          if (!looksEncrypted(plain)) {
            return {
              ok: true,
              mode: 'direct',
              bytesBase64: bytesToBase64(plain),
              bytesLength: plain.length,
              info: `${origin}, поток ${kind} расшифрован ключом (${(plain.length / 1048576).toFixed(2)} МБ)`,
            };
          }
          note += ', тот же поток расшифровать не удалось';
        } catch (e) {
          note += ', тот же поток: ' + String((e && e.message) || e);
        }
      }
      return {
        ok: false,
        error: `плеер отдаёт этот трек зашифрованным (режим «прямой файл», поток ${kind}), `
          + 'расшифровать его не получилось'
          + (note ? ` (${note})` : '')
          + ' — тайминги для него недоступны',
      };
    }
    return { ok: false, error: 'не удалось определить источник звука' };
  }

  // Uint8Array → base64, кусками: apply с огромным массивом падает по размеру стека
  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // Разведка: расшифровать то, что плеер уже передал
  async function decodeCurrent() {
    const reply = await askPage('collect-bytes', {}, 30000);
    if (!reply || !reply.bytes || !reply.bytes.length) {
      return { ok: false, error: 'плеер ещё не передал звук' };
    }
    try {
      return { ok: true, ...(await decodeAudio(reply.bytes)) };
    } catch (e) {
      return { ok: false, error: String((e && e.name ? e.name + ': ' : '') + ((e && e.message) || e)) };
    }
  }

  // --- Обмен с фоном ---

  let lastTrack = '';
  let lastPosition = null;

  const toPage = (message) => window.postMessage({ source: EXT, kind: 'command', ...message }, '*');

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE) return;

    // Ответ мира страницы на наш вопрос (collect-state, collect-bytes)
    if (data.id && pageWaiters.has(data.id)) {
      const resolve = pageWaiters.get(data.id);
      pageWaiters.delete(data.id);
      resolve(data);
      return;
    }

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
    // Сбор звука и расшифровка — для таймингов
    else if (msg.type === 'seek-collect') {
      runSeekCollect().then(sendResponse);
      return true;
    } else if (msg.type === 'timings-collect') {
      collectForTimings(msg).then(sendResponse);
      return true;
    } else if (msg.type === 'audio-decode-test') {
      decodeCurrent().then(sendResponse);
      return true;
    } else if (msg.type === 'timings-play') {
      // После расчёта трек играет с начала, как в Firefox
      postCommand('seek', { time: 0 });
      postCommand('play');
    }
  });
})();
