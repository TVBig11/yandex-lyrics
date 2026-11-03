// Следит за тем, что играет в веб-плеере Яндекс Музыки, и сообщает об этом фоновому скрипту.
// Источник данных — navigator.mediaSession: плеер сам заполняет его названием, исполнителем
// и обложкой, чтобы браузер и система могли показывать текущий трек.
// По команде фонового скрипта ставит трек на паузу и снова включает его (настройка
// «Ставить новый трек на паузу, пока ищутся текст и перевод»).
//
// Скрипт запускается до скриптов страницы (document_start), чтобы успеть перехватить
// обработчики медиаклавиш, которые регистрирует плеер.
(() => {
  const POLL_MS = 300;
  // Сколько ждать начала воспроизведения, если команда на паузу пришла раньше него
  const WAIT_PLAYING_MS = 5000;
  // Сколько трек должен уверенно играть, прежде чем ставить его на паузу
  const SETTLE_MS = 500;
  // Через сколько после попытки паузы проверять, встала ли она
  const CHECK_MS = 600;
  const PAUSE_ATTEMPTS = 3;
  // Перематывать в начало при возобновлении, только если трек успел проиграть не больше этого
  const REWIND_LIMIT_S = 10;

  // Подписи кнопок плеера (aria-label) в русском и английском интерфейсе
  const PAUSE_LABELS = ['Пауза', 'Pause'];
  const PLAY_LABELS = ['Воспроизведение', 'Play'];
  const NEXT_SELECTOR = 'button[aria-label="Следующая песня"], button[aria-label="Next song"]';

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // В Firefox content script видит страницу через защитную обёртку (Xray).
  // wrappedJSObject даёт доступ к объектам самой страницы, в том числе к mediaSession плеера.
  const page = window.wrappedJSObject || window;

  // Обработчики медиаклавиш плеера (play, pause, seekto…). Вызывая их, мы управляем
  // плеером так же, как клавиша «Пауза» на клавиатуре, и его интерфейс не сбивается.
  const actionHandlers = {};
  // Аудиоэлемент, который плеер запустил последним, — то есть играющий сейчас.
  // Плеер может не добавлять его в документ, поэтому перехватываем вызов play().
  let lastMedia = null;
  // Последняя позиция, переданная плеером через mediaSession.setPositionState
  let positionState = null; // { position, rate, at }

  // Разведка защиты аудиопотока: от неё зависит, можно ли анализировать звук прямо в браузере
  const keySystemsRequested = [];
  const watchedMedia = new WeakSet();
  let encryptedSeen = false;

  function watchEncryption(media) {
    if (watchedMedia.has(media)) return;
    watchedMedia.add(media);
    media.addEventListener('encrypted', () => { encryptedSeen = true; });
  }

  try {
    const originalSetActionHandler = window.MediaSession.prototype.setActionHandler;
    exportFunction(function (action, handler) {
      actionHandlers[action] = handler;
      return originalSetActionHandler.call(this, action, handler);
    }, window.MediaSession.prototype, { defineAs: 'setActionHandler' });

    // Плеер сообщает браузеру позицию трека — запоминаем её для подсветки строк
    const originalSetPositionState = window.MediaSession.prototype.setPositionState;
    exportFunction(function (state) {
      positionState = state && Number.isFinite(Number(state.position))
        ? { position: Number(state.position), rate: Number(state.playbackRate) || 1, at: Date.now() }
        : null;
      return originalSetPositionState.call(this, state);
    }, window.MediaSession.prototype, { defineAs: 'setPositionState' });

    const originalPlay = window.HTMLMediaElement.prototype.play;
    exportFunction(function () {
      lastMedia = this;
      watchEncryption(this);
      return originalPlay.call(this);
    }, window.HTMLMediaElement.prototype, { defineAs: 'play' });

    // Разведка: запрашивает ли плеер DRM-защиту (Encrypted Media Extensions)
    const originalRequestKeys = window.Navigator.prototype.requestMediaKeySystemAccess;
    if (originalRequestKeys) {
      exportFunction(function (keySystem, configs) {
        const name = String(keySystem);
        if (!keySystemsRequested.includes(name)) keySystemsRequested.push(name);
        return originalRequestKeys.call(this, keySystem, configs);
      }, window.Navigator.prototype, { defineAs: 'requestMediaKeySystemAccess' });
    }
  } catch (e) {
    console.warn('Тексты песен: не удалось подключиться к управлению плеером', e);
  }

  // --- Разведка: звук, который плеер загружает через MediaSource ---
  // Плеер сам скачивает трек кусками и передаёт их аудиоэлементу через SourceBuffer.appendBuffer.
  // Смотрим формат, сколько данных он успевает накопить (в том числе на паузе) и получается ли
  // у нас самих расшифровать эти куски в звук. Копии кусков живут только в памяти и только для
  // проверки расшифровки; на диск ничего не пишется.
  const MSE_KEEP_LIMIT = 80 * 1024 * 1024; // больше этого копий кусков не держим
  const MSE_RECORDS_SHOWN = 4;
  const MSE_RECORDS_LIMIT = 60;
  const mseRecords = [];     // по записи на каждый SourceBuffer, новые в конце
  const mseRecordOf = new WeakMap(); // SourceBuffer → запись
  const mseUrls = new Map(); // blob:-адрес → MediaSource
  let mseCounter = 0;

  // Кусок со страницы (ArrayBuffer или типизированный массив) → наша копия.
  // Объекты страницы видны скрипту через защитную обёртку, и не всякий способ копирования
  // через неё проходит (view.slice() упирается в «Permission denied … constructor»),
  // поэтому пробуем несколько и запоминаем, какой сработал.
  const COPY_METHODS = {
    // Конструктор Uint8Array копирует байты из чужого типизированного массива
    construct: (data) => (ArrayBuffer.isView(data)
      ? new Uint8Array(data)
      : new Uint8Array(new Uint8Array(data))),
    // Копирование через set в заранее созданный свой массив
    set: (data) => {
      const copy = new Uint8Array(Number(data.byteLength));
      copy.set(ArrayBuffer.isView(data) ? data : new Uint8Array(data));
      return copy;
    },
    structuredClone: (data) => {
      const clone = structuredClone(data);
      return ArrayBuffer.isView(clone) ? new Uint8Array(clone.buffer, clone.byteOffset, clone.byteLength) : new Uint8Array(clone);
    },
    // Через объект самой страницы, без обёртки
    unwrapped: (data) => {
      const raw = data.wrappedJSObject || data;
      const view = ArrayBuffer.isView(raw) ? raw : new window.wrappedJSObject.Uint8Array(raw);
      return Uint8Array.from(view);
    },
  };
  let copyMethod = null; // способ, который сработал
  const copyFailures = {}; // способ → ошибка

  function copyChunk(data) {
    const order = copyMethod ? [copyMethod] : Object.keys(COPY_METHODS);
    for (const name of order) {
      try {
        const copy = COPY_METHODS[name](data);
        if (copy.length !== Number(data.byteLength)) throw new Error(`скопировано ${copy.length} из ${data.byteLength} байт`);
        copyMethod = name;
        return copy;
      } catch (e) {
        copyFailures[name] = String(e && e.message || e);
      }
    }
    copyMethod = null;
    throw new Error('ни один способ копирования не сработал');
  }

  function trimKeptChunks() {
    let total = mseRecords.reduce((sum, r) => sum + r.keptBytes, 0);
    for (const r of mseRecords) {
      if (total <= MSE_KEEP_LIMIT) break;
      total -= r.keptBytes;
      r.chunks = [];
      r.keptBytes = 0;
      r.dropped = true;
    }
  }

  try {
    const originalCreateObjectURL = window.URL.createObjectURL;
    exportFunction(function (obj) {
      const url = originalCreateObjectURL.call(this, obj);
      try {
        if (obj instanceof window.MediaSource || Object.prototype.toString.call(obj) === '[object MediaSource]') {
          mseUrls.set(String(url), obj);
        }
      } catch {}
      return url;
    }, window.URL, { defineAs: 'createObjectURL' });

    const originalAddSourceBuffer = window.MediaSource.prototype.addSourceBuffer;
    exportFunction(function (mime) {
      const sb = originalAddSourceBuffer.call(this, mime);
      const record = {
        id: ++mseCounter, ms: this, mime: String(mime), created: Date.now(),
        appends: 0, bytes: 0, removes: 0, firstAppendAt: 0, lastAppendAt: 0,
        timestampOffsets: [], chunks: [], keptBytes: 0, dropped: false, copyError: null,
        // Сегменты MP4 по времени — для сбора трека перемоткой (mp4.js)
        collector: new Mp4Collector(), collectError: null,
      };
      mseRecordOf.set(sb, record);
      mseRecords.push(record);
      // При перемотке плеер может создавать новый буфер на каждый шаг — держим их с запасом
      if (mseRecords.length > MSE_RECORDS_LIMIT) mseRecords.shift();
      return sb;
    }, window.MediaSource.prototype, { defineAs: 'addSourceBuffer' });

    const originalAppendBuffer = window.SourceBuffer.prototype.appendBuffer;
    exportFunction(function (data) {
      const record = mseRecordOf.get(this);
      if (record) {
        try {
          const offset = Number(this.timestampOffset) || 0;
          if (!record.timestampOffsets.includes(offset) && record.timestampOffsets.length < 5) {
            record.timestampOffsets.push(offset);
          }
          // Сначала считаем — это нужно разведке, даже если скопировать кусок не выйдет
          record.appends++;
          record.bytes += Number(data.byteLength) || 0;
          record.lastAppendAt = Date.now();
          if (!record.firstAppendAt) record.firstAppendAt = record.lastAppendAt;
          const chunk = copyChunk(data);
          try {
            record.collector.feed(chunk);
          } catch (e) {
            record.collectError = String(e && e.message || e);
          }
          if (!record.dropped) {
            record.chunks.push(chunk);
            record.keptBytes += chunk.length;
            trimKeptChunks();
          }
        } catch (e) {
          record.copyError = String(e && e.message || e);
        }
      }
      return originalAppendBuffer.call(this, data);
    }, window.SourceBuffer.prototype, { defineAs: 'appendBuffer' });

    const originalRemove = window.SourceBuffer.prototype.remove;
    exportFunction(function (start, end) {
      const record = mseRecordOf.get(this);
      if (record) record.removes++;
      return originalRemove.call(this, start, end);
    }, window.SourceBuffer.prototype, { defineAs: 'remove' });
  } catch (e) {
    console.warn('Тексты песен: не удалось подключиться к MediaSource', e);
  }

  function mediaSrc(media) {
    return media ? String(media.currentSrc || media.src || '') : '';
  }

  // Запись SourceBuffer, из которого играет текущий аудиоэлемент (или самая свежая).
  // Если плеер дал аудиоэлементу прямую ссылку на файл, MediaSource не участвует — null.
  function currentMseRecord(media) {
    if (media && !mediaSrc(media).startsWith('blob:')) return null;
    const ms = media && mseUrls.get(mediaSrc(media));
    const own = ms ? mseRecords.filter((r) => r.ms === ms) : [];
    return own[own.length - 1] || mseRecords[mseRecords.length - 1] || null;
  }

  // Буферизовано: все диапазоны и сколько секунд накоплено вперёд от текущей позиции
  function bufferedInfo(media) {
    if (!media || !media.buffered) return null;
    const ranges = [];
    let ahead = 0;
    for (let i = 0; i < media.buffered.length; i++) {
      const start = media.buffered.start(i);
      const end = media.buffered.end(i);
      ranges.push(start.toFixed(1) + '–' + end.toFixed(1));
      if (start <= media.currentTime + 0.5 && end >= media.currentTime) ahead = end - media.currentTime;
    }
    return { ranges, ahead };
  }

  const mb = (bytes) => (bytes / 1048576).toFixed(2) + ' МБ';

  // Ход буферизации текущего трека: снимок раз в 2 секунды, первые 2 минуты
  const TIMELINE_STEP_MS = 2000;
  const TIMELINE_LIMIT = 60;
  let timeline = { key: '', startedAt: 0, lastAt: 0, samples: [] };

  function sampleTimeline(key) {
    if (timeline.key !== key) timeline = { key, startedAt: Date.now(), lastAt: 0, samples: [] };
    const now = Date.now();
    if (now - timeline.lastAt < TIMELINE_STEP_MS || timeline.samples.length >= TIMELINE_LIMIT) return;
    timeline.lastAt = now;
    const media = currentMedia();
    if (!media) return;
    const buf = bufferedInfo(media);
    const record = currentMseRecord(media);
    timeline.samples.push(
      `+${Math.round((now - timeline.startedAt) / 1000)}с поз ${media.currentTime.toFixed(1)} ${media.paused ? 'пауза' : 'играет'}`
      + ` · вперёд ${buf ? buf.ahead.toFixed(1) : '?'} с · ${record ? mb(record.bytes) : '—'}`);
  }

  // Журнал режимов последних треков: как плеер отдавал звук и сколько секунд было скачано вперёд
  const MODE_HISTORY_LIMIT = 10;
  let modeHistory = []; // [{ key, track, modes, maxAhead }], новые в начале

  function noteMode(track, key) {
    const media = currentMedia();
    if (!media || !mediaSrc(media)) return;
    const mode = mediaSrc(media).startsWith('blob:') ? 'MediaSource' : 'прямой файл';
    let entry = modeHistory.find((e) => e.key === key);
    if (!entry) {
      entry = { key, track: track.artist + ' — ' + track.title, modes: [], maxAhead: 0 };
      modeHistory = [entry, ...modeHistory].slice(0, MODE_HISTORY_LIMIT);
    }
    if (entry.modes[entry.modes.length - 1] !== mode) entry.modes.push(mode);
    const buf = bufferedInfo(media);
    if (buf) entry.maxAhead = Math.max(entry.maxAhead, buf.ahead);
  }

  function mseInfo() {
    const media = currentMedia();
    const current = currentMseRecord(media);
    const buf = bufferedInfo(media);
    return {
      mode: !media ? null : mediaSrc(media).startsWith('blob:') ? 'MediaSource' : 'прямой файл',
      duration: media && Number.isFinite(media.duration) ? Number(media.duration.toFixed(1)) : null,
      buffered: buf ? buf.ranges : null,
      bufferedAhead: buf ? Number(buf.ahead.toFixed(1)) : null,
      currentBuffer: current ? current.id : null,
      copyMethod,
      copyFailures,
      buffers: mseRecords.slice(-MSE_RECORDS_SHOWN).map((r) => ({
        id: r.id,
        mime: r.mime,
        appends: r.appends,
        received: mb(r.bytes),
        kept: r.dropped ? 'сброшено (лимит памяти)' : mb(r.keptBytes),
        removes: r.removes,
        timestampOffsets: r.timestampOffsets,
        appendingFor: r.firstAppendAt ? Math.round((r.lastAppendAt - r.firstAppendAt) / 1000) + ' с' : '—',
        copyError: r.copyError,
        segments: r.collector.segments.size,
        collectError: r.collectError || (r.collector.warnings.length ? r.collector.warnings.join('; ') : null),
      })),
      timeline: timeline.samples,
      modeHistory: modeHistory.map((e) => `${e.track}: ${e.modes.join(' → ')}, вперёд до ${Math.round(e.maxAhead)} с`),
      decodeTest,
      seekCollect,
    };
  }

  // --- Разведка: сбор трека MediaSource перемоткой на паузе ---
  // На паузе плеер подкачивает около 20 секунд вперёд от позиции. Перематываем его (тем же
  // обработчиком seekto, что у медиаклавиш) к концу уже собранного, пока не соберём весь трек,
  // затем возвращаем на 0. Звук собирается только в памяти, для анализа, и сразу выбрасывается.
  const COLLECT_STEP_TIMEOUT_MS = 6000; // столько ждём подкачки после одной перемотки
  const COLLECT_MAX_STEPS = 60;
  const COLLECT_MAX_MS = 180000;
  const COLLECT_END_SLACK_S = 1;         // трек собран, если до конца осталось меньше этого
  const COLLECT_SETTLE_MS = 300;         // подкачка затихла, если столько не приходило новых сегментов
  const COLLECT_REWIND_CHECK_MS = 600;   // через сколько после возврата на 0 проверять позицию
  let seekCollect = null; // { status, log, result }
  // Собранный перемоткой трек — только в памяти, для страницы проверки Whisper; при смене трека
  // уже не отдаётся. { key, bytes }
  let collectedAudio = null;

  function seekPlayer(time) {
    if (callAction('seekto', { seekTime: time })) return 'seekto';
    const media = currentMedia();
    if (!media) return null;
    media.currentTime = time;
    return 'аудиоэлемент';
  }

  function pauseAny() {
    for (const pause of Object.values(PAUSE_METHODS)) if (pause()) return;
  }

  // Возвращает трек в начало и проверяет, что он туда встал. В прошлый раз обработчик seekto
  // с временем 0 трек не сдвинул — пробуем его ещё раз, затем крошечное время, затем аудиоэлемент.
  async function rewindAfterCollect(media) {
    const attempts = [
      ['seekto 0', () => callAction('seekto', { seekTime: 0 })],
      ['seekto 0.01', () => callAction('seekto', { seekTime: 0.01 })],
      ['аудиоэлемент', () => { media.currentTime = 0; return true; }],
    ];
    for (const [name, attempt] of attempts) {
      if (!attempt()) {
        collectStep(`возврат на 0 (${name}): недоступно`);
        continue;
      }
      await sleep(COLLECT_REWIND_CHECK_MS);
      if (!media.paused) pauseAny();
      const ok = media.currentTime < 1;
      collectStep(`возврат на 0 (${name}): позиция ${media.currentTime.toFixed(1)} с, ${media.paused ? 'пауза' : 'играет'}${ok ? ' ✓' : ''}`);
      if (ok) return true;
    }
    return false;
  }

  function collectStep(text) {
    seekCollect.log.push(text);
    lastAudioInfo = ''; // показать ход сбора в «Диагностике» сразу
    sendAudioInfo();
  }

  async function runSeekCollect() {
    if (seekCollect && seekCollect.status === 'идёт') return { ok: false, error: 'сбор уже идёт' };
    const media = currentMedia();
    if (!media || !mediaSrc(media).startsWith('blob:')) return { ok: false, error: 'трек играет не через MediaSource' };
    if (!media.paused) return { ok: false, error: 'сначала поставьте трек на паузу' };
    const duration = media.duration;
    if (!Number.isFinite(duration) || duration <= 0) return { ok: false, error: 'неизвестна длительность трека' };

    const key = lastTrackKey;
    const startRecord = currentMseRecord(media);
    const firstId = startRecord ? startRecord.id : mseCounter + 1;
    const collectors = () => mseRecords.filter((r) => r.id >= firstId).map((r) => r.collector);
    const coverage = () => mp4Coverage(mp4MergeSegments(collectors()));

    seekCollect = { status: 'идёт', log: [], result: null };
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    let cov = coverage();
    collectStep(`начало: трек ${duration.toFixed(1)} с, позиция ${media.currentTime.toFixed(1)} с, уже собрано до ${cov.until.toFixed(1)} с`);

    let steps = 0;
    let stuck = 0;
    let stopReason = 'собран до конца';
    while (cov.until < duration - COLLECT_END_SLACK_S) {
      if (lastTrackKey !== key) { stopReason = 'трек переключили'; break; }
      if (steps >= COLLECT_MAX_STEPS || elapsed() > COLLECT_MAX_MS) { stopReason = 'превышен лимит шагов или времени'; break; }
      steps++;
      const target = Math.min(cov.until + 0.5, duration - COLLECT_END_SLACK_S);
      const stepStarted = performance.now();
      const method = seekPlayer(target);
      const fromUntil = cov.until;
      let grown = false;
      let resumed = false;
      let lastGrowth = 0;
      while (performance.now() - stepStarted < COLLECT_STEP_TIMEOUT_MS) {
        await sleep(100);
        // Если плеер после перемотки сам включил звук — снова ставим паузу
        if (!media.paused) {
          resumed = true;
          pauseAny();
        }
        const next = coverage();
        if (next.until > cov.until + 0.01) {
          cov = next;
          lastGrowth = performance.now();
          if (cov.until > fromUntil + 1) grown = true;
        }
        // Плеер подкачивает по сегменту в несколько секунд — ждём, пока подкачка затихнет
        if (grown && performance.now() - lastGrowth >= COLLECT_SETTLE_MS) break;
      }
      timingsProgress(`Собираю звук перемоткой: ${Math.round(cov.until)} из ${Math.round(duration)} с`);
      collectStep(`шаг ${steps}: перемотка (${method}) на ${target.toFixed(1)} с → собрано до ${cov.until.toFixed(1)} с`
        + ` за ${Math.round(performance.now() - stepStarted)} мс${grown ? '' : ', подкачки не дождался'}`
        + (resumed ? ', плеер сам включил звук — поставил паузу' : ''));
      if (grown) stuck = 0;
      else if (++stuck >= 2) { stopReason = 'плеер перестал подкачивать'; break; }
    }

    collectStep(`${stopReason}; всего ${elapsed()} мс`);
    await rewindAfterCollect(media);

    // Склеиваем собранное и пробуем расшифровать целиком
    const all = collectors();
    const segments = mp4MergeSegments(all);
    const final = mp4Coverage(segments);
    const withInit = all.find((c) => c.init);
    const result = {
      steps,
      tookMs: elapsed(),
      trackSeconds: Number(duration.toFixed(1)),
      collectedUntil: Number(final.until.toFixed(1)),
      collectedSeconds: Number(final.total.toFixed(1)),
      gaps: final.gaps,
      segments: final.count,
      buffersUsed: all.length,
    };
    if (!withInit || !segments.length) {
      Object.assign(result, { ok: false, error: withInit ? 'нет сегментов' : 'нет инициализирующего сегмента' });
    } else {
      const bytes = concatBytes([withInit.init, ...segments.map((seg) => seg.bytes)]);
      // Копия до расшифровки: decodeAudioData забирает буфер себе
      collectedAudio = { key, bytes: bytes.slice() };
      result.input = mb(bytes.length);
      const decodeStarted = performance.now();
      try {
        const ctx = new OfflineAudioContext(1, 1, 44100);
        const audio = await ctx.decodeAudioData(bytes.buffer);
        const data = audio.getChannelData(0);
        const step = Math.max(1, Math.floor(data.length / 20000));
        let sum = 0;
        let n = 0;
        for (let i = 0; i < data.length; i += step, n++) sum += data[i] * data[i];
        Object.assign(result, {
          ok: true,
          decodedSeconds: Number(audio.duration.toFixed(1)),
          sampleRate: audio.sampleRate,
          channels: audio.numberOfChannels,
          rms: Number(Math.sqrt(sum / Math.max(1, n)).toFixed(4)),
          decodeMs: Math.round(performance.now() - decodeStarted),
        });
      } catch (e) {
        Object.assign(result, { ok: false, error: String((e && e.name ? e.name + ': ' : '') + (e && e.message || e)) });
      }
    }
    seekCollect.status = 'готово';
    seekCollect.result = result;
    lastAudioInfo = '';
    sendAudioInfo();
    return result;
  }

  // --- Сбор трека для таймингов Whisper (кнопка «Тайминги») ---
  // Трек ставим на паузу и возвращаем в начало. MediaSource собираем перемоткой и отдаём сами.
  // Прямой файл браузер обычно держит целиком, и перемотка новых загрузок не вызывает — его
  // берёт фоновый скрипт (whisper/timings.js) по адресу из аудиоэлемента.
  // Трек собран не целиком, если до конца осталось больше этого
  const TIMINGS_END_SLACK_S = 2;

  // Ход сбора — фоновому скрипту, который показывает его на кнопке «Тайминги»
  function timingsProgress(text) {
    browser.runtime.sendMessage({ type: 'timings-progress', text }).catch(() => {});
  }

  // Пауза с проверкой: плеер может тут же включить звук обратно
  async function pausePlayer(media) {
    for (let attempt = 1; attempt <= PAUSE_ATTEMPTS && !media.paused; attempt++) {
      for (const method of Object.values(PAUSE_METHODS)) {
        if (!method()) continue;
        await sleep(CHECK_MS);
        if (media.paused) break;
      }
    }
    if (!media.paused) return false;
    await sleep(CHECK_MS);
    return media.paused;
  }

  async function collectForTimings() {
    const media = currentMedia();
    if (!media || !mediaSrc(media)) return { ok: false, error: 'плеер ещё не запускал трек' };
    if (seekCollect && seekCollect.status === 'идёт') return { ok: false, error: 'сбор трека уже идёт' };
    // Пауза «пока ищутся текст и перевод» больше ни при чём: трек остановлен для таймингов
    hold = null;
    timingsProgress('Ставлю трек на паузу…');
    if (!(await pausePlayer(media))) return { ok: false, error: 'не удалось поставить трек на паузу' };
    seekPlayer(0);
    await sleep(COLLECT_REWIND_CHECK_MS);
    if (!media.paused) pauseAny();

    if (!mediaSrc(media).startsWith('blob:')) return { ok: true, mode: 'direct', src: mediaSrc(media) };
    const r = await runSeekCollect();
    if (!r.ok) return { ok: false, error: 'не удалось собрать трек: ' + r.error };
    if (r.collectedUntil < r.trackSeconds - TIMINGS_END_SLACK_S) {
      return { ok: false, error: `трек собран не целиком: до ${r.collectedUntil} с из ${r.trackSeconds} с` };
    }
    if (!collectedAudio || collectedAudio.key !== lastTrackKey) return { ok: false, error: 'трек переключили' };
    return { ok: true, mode: 'MediaSource', bytes: collectedAudio.bytes };
  }

  // Тайминги готовы — включаем трек с начала. Если его уже включили сами, не трогаем.
  async function playFromStart() {
    const media = currentMedia();
    if (!media || !media.paused) return;
    if (media.currentTime > 0.5) {
      if (!callAction('seekto', { seekTime: 0.01 })) media.currentTime = 0;
      await sleep(COLLECT_REWIND_CHECK_MS);
    }
    for (const method of Object.values(RESUME_METHODS)) {
      if (method()) return;
    }
  }

  // Звук текущего трека для страницы проверки Whisper: собранный перемоткой (MediaSource)
  // или адрес прямого файла — его отдаёт фоновый скрипт (direct-audio.js)
  function trackAudio() {
    const media = currentMedia();
    if (!media || !mediaSrc(media)) return { error: 'плеер ещё не запускал трек' };
    if (!mediaSrc(media).startsWith('blob:')) return { mode: 'direct', src: mediaSrc(media) };
    if (collectedAudio && collectedAudio.key === lastTrackKey) return { mode: 'MediaSource', bytes: collectedAudio.bytes };
    return { mode: 'MediaSource', error: 'трек ещё не собран — нажмите «Собрать трек перемоткой» в «Диагностике»' };
  }

  // Проверка: склеиваем куски текущего буфера и пробуем расшифровать их сами
  let decodeTest = null;

  async function runDecodeTest() {
    const media = currentMedia();
    // Прямой файл перехватывает и расшифровывает фоновый скрипт (direct-audio.js)
    if (media && mediaSrc(media) && !mediaSrc(media).startsWith('blob:')) {
      return { mode: 'direct', src: mediaSrc(media) };
    }
    const record = currentMseRecord(media);
    if (!record) return (decodeTest = { ok: false, error: 'плеер ещё не создал SourceBuffer' });
    if (record.dropped || !record.chunks.length) {
      return (decodeTest = { ok: false, buffer: record.id, error: 'куски этого буфера не сохранены' });
    }
    const bytes = new Uint8Array(record.keptBytes);
    let offset = 0;
    for (const chunk of record.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const size = mb(bytes.length); // после расшифровки буфер будет пуст
    const started = performance.now();
    try {
      const ctx = new OfflineAudioContext(1, 1, 44100);
      const audio = await ctx.decodeAudioData(bytes.buffer);
      // Не тишина ли: средняя громкость по выборке отсчётов первого канала
      const data = audio.getChannelData(0);
      const step = Math.max(1, Math.floor(data.length / 20000));
      let sum = 0;
      let n = 0;
      for (let i = 0; i < data.length; i += step, n++) sum += data[i] * data[i];
      decodeTest = {
        ok: true,
        buffer: record.id,
        mime: record.mime,
        input: size,
        decodedSeconds: Number(audio.duration.toFixed(1)),
        trackSeconds: media && Number.isFinite(media.duration) ? Number(media.duration.toFixed(1)) : null,
        sampleRate: audio.sampleRate,
        channels: audio.numberOfChannels,
        rms: Number(Math.sqrt(sum / Math.max(1, n)).toFixed(4)),
        tookMs: Math.round(performance.now() - started),
      };
    } catch (e) {
      decodeTest = {
        ok: false,
        buffer: record.id,
        mime: record.mime,
        input: size,
        error: String(e && (e.name ? e.name + ': ' : '') + (e && e.message || e)),
        tookMs: Math.round(performance.now() - started),
      };
    }
    lastAudioInfo = ''; // отправить свежие сведения в «Диагностику»
    sendAudioInfo();
    return decodeTest;
  }

  let lastSent;
  let lastTrackKey = '';
  let hold = null; // { key, pausedByUs } — пауза, поставленная по команде фонового скрипта

  // Из списка обложек разных размеров берём самую большую
  function pickArtwork(artwork) {
    if (!artwork || !artwork.length) return null;
    let best = null;
    let bestSize = -1;
    for (let i = 0; i < artwork.length; i++) {
      const size = parseInt(String(artwork[i].sizes || '').split('x')[0], 10) || 0;
      if (size > bestSize) {
        best = String(artwork[i].src);
        bestSize = size;
      }
    }
    return best;
  }

  function currentMedia() {
    if (lastMedia) return lastMedia;
    const media = document.querySelectorAll('audio, video');
    return media.length === 1 ? media[0] : null;
  }

  // Длительность трека помогает найти текст нужной версии песни
  function readDuration() {
    const media = currentMedia();
    const d = media ? media.duration : NaN;
    return Number.isFinite(d) && d > 0 ? Math.round(d) : null;
  }

  function readTrack() {
    let session;
    try {
      session = page.navigator.mediaSession;
    } catch {
      return null;
    }
    const md = session && session.metadata;
    if (!md || !md.title) return null;
    return {
      title: String(md.title),
      artist: cleanArtist(md.artist),
      album: String(md.album || ''),
      artwork: pickArtwork(md.artwork),
      duration: readDuration(),
      playbackState: String(session.playbackState || 'none'),
    };
  }

  // Тот же ключ трека, что и в background.js
  function trackKey(track) {
    return track ? (String(track.artist).split(',')[0].trim() + ' — ' + track.title).toLowerCase() : '';
  }

  // Яндекс иногда повторяет исполнителя: «The Beatles, The Beatles» — убираем повторы
  function cleanArtist(artist) {
    const seen = new Set();
    return String(artist || '').split(/\s*,\s*/).filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).join(', ');
  }

  function callAction(action, details) {
    const handler = actionHandlers[action];
    if (!handler) return false;
    try {
      handler(cloneInto({ action, ...details }, window));
      return true;
    } catch (e) {
      console.warn('Тексты песен: обработчик плеера «' + action + '» не сработал', e);
      return false;
    }
  }

  // Кнопка «Воспроизведение»/«Пауза» на панели плеера — она стоит в одной группе
  // с кнопкой «Следующая песня». Нажать её — ровно то же, что сделать это рукой.
  function playerButton(labels) {
    for (const next of document.querySelectorAll(NEXT_SELECTOR)) {
      const group = next.parentElement;
      if (!group) continue;
      for (const btn of group.querySelectorAll('button')) {
        if (labels.includes(btn.getAttribute('aria-label'))) return btn;
      }
    }
    return null;
  }

  function isPlaying() {
    const media = currentMedia();
    if (media) return !media.paused;
    const track = readTrack();
    return Boolean(track && track.playbackState === 'playing');
  }

  // Способы поставить на паузу, от самого «человеческого» к самому прямому.
  // Каждый возвращает false, если применить его не к чему.
  const PAUSE_METHODS = {
    'кнопка плеера': () => {
      const btn = playerButton(PAUSE_LABELS);
      if (!btn) return false;
      btn.click();
      return true;
    },
    'обработчик медиаклавиши': () => callAction('pause'),
    'аудиоэлемент': () => {
      const media = currentMedia();
      if (!media) return false;
      media.pause();
      return true;
    },
  };

  const RESUME_METHODS = {
    'кнопка плеера': () => {
      const btn = playerButton(PLAY_LABELS);
      if (!btn) return false;
      btn.click();
      return true;
    },
    'обработчик медиаклавиши': () => callAction('play'),
    'аудиоэлемент': () => {
      const media = currentMedia();
      if (!media) return false;
      media.play();
      return true;
    },
  };

  function rewindToStart() {
    const media = currentMedia();
    if (media && media.currentTime > REWIND_LIMIT_S) return;
    if (!callAction('seekto', { seekTime: 0 }) && media) media.currentTime = 0;
  }

  // Журнал последней попытки паузы — уходит в «Диагностику» боковой панели
  function report(log) {
    const info = {
      handlers: Object.keys(actionHandlers).filter((a) => actionHandlers[a]),
      mediaHooked: Boolean(lastMedia),
      mediaInDocument: document.querySelectorAll('audio, video').length,
      pauseButton: Boolean(playerButton(PAUSE_LABELS)),
      playButton: Boolean(playerButton(PLAY_LABELS)),
      log,
    };
    browser.runtime.sendMessage({ type: 'player-debug', info }).catch(() => {});
  }

  const holdActive = (key) => hold && hold.key === key && lastTrackKey === key;

  async function startHold(key) {
    hold = { key, pausedBy: null };
    const log = [];
    const started = Date.now();
    const stamp = (text) => log.push(((Date.now() - started) / 1000).toFixed(1) + ' с: ' + text);

    // Ставить на паузу трек, который ещё только запускается, бесполезно: плеер доиграет
    // запуск и включит звук. Ждём, пока он действительно заиграет.
    let playingSince = null;
    while (Date.now() - started < WAIT_PLAYING_MS) {
      if (!holdActive(key)) return;
      const media = currentMedia();
      const playing = isPlaying() && (!media || media.currentTime > 0.3);
      if (playing && playingSince === null) playingSince = Date.now();
      if (!playing) playingSince = null;
      if (playingSince !== null && Date.now() - playingSince >= SETTLE_MS) break;
      await sleep(100);
    }
    if (playingSince === null) {
      stamp('трек так и не заиграл — паузу не ставим');
      report(log);
      return;
    }
    stamp('трек играет');

    for (let attempt = 1; attempt <= PAUSE_ATTEMPTS; attempt++) {
      for (const [name, method] of Object.entries(PAUSE_METHODS)) {
        if (!holdActive(key)) return;
        if (!method()) {
          if (attempt === 1) stamp(name + ': недоступен');
          continue;
        }
        await sleep(CHECK_MS);
        if (isPlaying()) {
          stamp(name + ': не сработал');
          continue;
        }
        // Пауза встала — но плеер может тут же включить звук обратно, проверяем ещё раз
        await sleep(CHECK_MS * 2);
        if (isPlaying()) {
          stamp(name + ': плеер снова включил звук');
          continue;
        }
        hold.pausedBy = name;
        stamp(name + ': пауза ✓');
        report(log);
        return;
      }
    }
    stamp('поставить на паузу не удалось');
    report(log);
  }

  function releaseHold(key) {
    if (!hold || hold.key !== key) return;
    const { pausedBy } = hold;
    hold = null;
    if (!pausedBy) return;
    const track = readTrack();
    // Пользователь уже включил трек сам или переключил на другой — ничего не трогаем
    if (!track || trackKey(track) !== key || isPlaying()) return;
    rewindToStart();
    // Включаем тем же способом, каким ставили на паузу, а если он недоступен — любым другим
    const order = [pausedBy, ...Object.keys(RESUME_METHODS).filter((name) => name !== pausedBy)];
    for (const name of order) {
      if (RESUME_METHODS[name]()) return;
    }
  }

  // Позиция воспроизведения в секундах: точнее всего — у самого аудиоэлемента,
  // иначе — из последнего setPositionState с поправкой на прошедшее время
  function readPosition() {
    const media = currentMedia();
    if (media && Number.isFinite(media.currentTime) && media.currentTime > 0) {
      return { position: media.currentTime, playing: !media.paused, rate: media.playbackRate || 1, source: 'аудиоэлемент' };
    }
    if (positionState) {
      const playing = isPlaying();
      const elapsed = playing ? ((Date.now() - positionState.at) / 1000) * positionState.rate : 0;
      return { position: positionState.position + elapsed, playing, rate: positionState.rate, source: 'mediaSession' };
    }
    return null;
  }

  // Откуда плеер берёт звук и защищён ли он. blob: означает MediaSource — данные
  // плеер загружает сам; mediaKeys или событие encrypted — поток под DRM.
  function audioInfo() {
    const media = currentMedia();
    let source = null;
    if (media) {
      const src = String(media.currentSrc || media.src || '');
      if (src.startsWith('blob:')) source = 'blob (MediaSource)';
      else if (src) {
        try { source = new URL(src).host; } catch { source = 'другое'; }
      } else source = '(пусто)';
    }
    return {
      mediaFound: Boolean(media),
      source,
      mediaKeys: Boolean(media && media.mediaKeys),
      encryptedEvent: encryptedSeen,
      keySystemsRequested: keySystemsRequested.slice(),
      mse: mseInfo(),
    };
  }

  // Пока плеер подгружает звук, сведения меняются постоянно — отправляем не чаще раза в секунду
  const AUDIO_INFO_INTERVAL_MS = 1000;
  let lastAudioInfo = '';
  let lastAudioInfoAt = 0;

  function sendAudioInfo() {
    if (Date.now() - lastAudioInfoAt < AUDIO_INFO_INTERVAL_MS && lastAudioInfo) return;
    const json = JSON.stringify(audioInfo());
    if (json === lastAudioInfo) return;
    lastAudioInfo = json;
    lastAudioInfoAt = Date.now();
    browser.runtime.sendMessage({ type: 'audio-debug', info: JSON.parse(json) }).catch(() => {});
  }

  // --- Режим «Текст» плеера ---
  // Плеер загружает текст с таймингами, только когда открыт «Текст» (кнопка «Включить
  // текстомузыку» на панели плеера; открывает полноэкранный плеер с текстом). По команде
  // фонового скрипта ненадолго открываем его и прячем на это время:
  //  - если плеер уже развёрнут на весь экран — только панель текста, чтобы режим не пропадал;
  //  - если нет — весь полноэкранный плеер, который откроется вместе с текстом.
  // Кнопок «Текст» может быть две (на панели плеера и в полноэкранном плеере) — работаем с видимой.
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

  function setHidden(what) {
    const existing = document.getElementById(HIDE_STYLE_ID);
    if (existing) existing.remove();
    if (!what) return;
    const style = document.createElement('style');
    style.id = HIDE_STYLE_ID;
    style.textContent = (what === 'lyrics' ? '[class*="SyncLyrics"]' : '[class*="FullscreenPlayer"], [class*="SyncLyrics"]') + ' ' + HIDE_RULE;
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

  let lastPositionSent = null;

  // Позицию получает боковая панель (и только она): ~3 раза в секунду, пока трек играет
  function sendPosition(track) {
    const pos = track && readPosition();
    if (!pos) return;
    const last = lastPositionSent;
    if (!pos.playing && last && !last.playing && Math.abs(last.position - pos.position) < 0.05) return;
    lastPositionSent = pos;
    // Как плеер отдаёт звук — для строки позиции в «Диагностике»
    const media = currentMedia();
    const mode = !mediaSrc(media) ? null : mediaSrc(media).startsWith('blob:') ? 'MediaSource' : 'прямой файл';
    browser.runtime.sendMessage({ type: 'position', key: trackKey(track), ...pos, mode, at: Date.now() }).catch(() => {});
  }

  function tick() {
    const track = readTrack();
    const key = trackKey(track);
    if (key !== lastTrackKey) {
      lastTrackKey = key;
      hold = null; // трек переключили — паузу для прежнего трека забываем
    }
    sendPosition(track);
    if (track) {
      sampleTimeline(key);
      noteMode(track, key);
      sendAudioInfo();
    }
    const json = JSON.stringify(track);
    if (json === lastSent) return;
    lastSent = json;
    browser.runtime.sendMessage({ type: 'now-playing', track }).catch(() => {});
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'hold') startHold(msg.key);
    else if (msg.type === 'release') releaseHold(msg.key);
    // Боковую панель открыли на паузе — пришлём позицию ещё раз
    else if (msg.type === 'get-position') lastPositionSent = null;
    else if (msg.type === 'ym-open') return Promise.resolve({ result: openLyrics() });
    else if (msg.type === 'ym-close') closeLyrics();
    else if (msg.type === 'audio-decode-test') return runDecodeTest();
    else if (msg.type === 'seek-collect') return runSeekCollect();
    else if (msg.type === 'get-track-audio') return Promise.resolve(trackAudio());
    else if (msg.type === 'timings-collect') return collectForTimings();
    else if (msg.type === 'timings-play') playFromStart();
  });

  setInterval(tick, POLL_MS);
  tick();
})();
