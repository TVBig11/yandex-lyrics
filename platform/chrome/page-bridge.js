// Работает в мире страницы (Chrome, world: MAIN). Делает две вещи:
//  1) читает то, что плеер сам отдаёт в navigator.mediaSession (название, исполнитель,
//     альбом, обложку, позицию) и управляет воспроизведением через обработчики медиаклавиш;
//  2) перехватывает ответы плеера вместо webRequest: в MV3 нельзя прочитать тело ответа,
//     поэтому оборачиваем fetch и XMLHttpRequest — так же, как Firefox-версия делает это
//     через filterResponseData. Оттуда берём текст песни Яндекса и год альбома.
// Обмен с content.js идёт через window.postMessage: мир страницы и content script разделены.
(() => {
  const PAGE = 'yandex-lyrics-page';
  const EXT = 'yandex-lyrics';
  const POLL_MS = 300;
  // Сколько ждать начала воспроизведения, если команда на паузу пришла раньше него
  const WAIT_PLAYING_MS = 5000;
  // Сколько трек должен уверенно играть, прежде чем ставить его на паузу
  const SETTLE_MS = 500;
  // Перематывать в начало при возобновлении, только если трек успел проиграть не больше этого
  const REWIND_LIMIT_S = 10;
  // Ответы больше этого не разбираем: очередь целиком бывает в мегабайтах
  const MAX_JSON_BYTES = 12 * 1024 * 1024;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // --- Состояние плеера ---

  // Обработчики медиаклавиш плеера (play, pause, seekto…)
  const actionHandlers = {};
  // Последняя позиция, переданная плеером через mediaSession.setPositionState
  let positionState = null; // { position, rate, at }
  // Аудиоэлемент, который плеер запустил последним
  let lastMedia = null;
  // Позиция, на которой мы поставили трек на паузу
  let holdPosition = null;

  try {
    const proto = window.MediaSession && window.MediaSession.prototype;
    if (proto) {
      const originalSetActionHandler = proto.setActionHandler;
      proto.setActionHandler = function (action, handler) {
        actionHandlers[action] = handler;
        return originalSetActionHandler.call(this, action, handler);
      };

      const originalSetPositionState = proto.setPositionState;
      proto.setPositionState = function (state) {
        if (state && typeof state.position === 'number') {
          positionState = {
            position: state.position,
            rate: state.playbackRate || 1,
            at: Date.now(),
          };
        }
        return originalSetPositionState.apply(this, arguments);
      };
    }

    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      lastMedia = this; // плеер может не добавлять элемент в документ
      return originalPlay.apply(this, arguments);
    };
  } catch {
    // страница может не дать переопределить — работаем на том, что доступно
  }

  function currentMedia() {
    if (lastMedia) return lastMedia;
    const list = document.querySelectorAll('audio, video');
    return list.length === 1 ? list[0] : null;
  }

  // Из списка обложек разных размеров берём самую большую
  function pickArtwork(artwork) {
    if (!artwork || !artwork.length) return null;
    let best = null;
    let bestSize = -1;
    for (const image of artwork) {
      const size = parseInt(String((image && image.sizes) || '').split('x')[0], 10) || 0;
      if (size > bestSize) {
        best = String(image.src);
        bestSize = size;
      }
    }
    return best;
  }

  // Яндекс иногда повторяет исполнителя: «The Beatles, The Beatles» — убираем повторы
  function cleanArtist(artist) {
    const seen = new Set();
    return String(artist || '')
      .split(/\s*,\s*/)
      .filter((name) => {
        const key = name.toLowerCase();
        if (!name || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .join(', ');
  }

  function readDuration() {
    const media = currentMedia();
    const d = media ? media.duration : NaN;
    return Number.isFinite(d) && d > 0 ? Math.round(d) : null;
  }

  function readTrack() {
    const session = navigator.mediaSession;
    const md = session && session.metadata;
    if (!md || !md.title) return null;
    return {
      title: String(md.title),
      artist: cleanArtist(md.artist),
      album: String(md.album || ''),
      artwork: pickArtwork(md.artwork),
      duration: readDuration(),
      playbackState: String((session && session.playbackState) || 'none'),
    };
  }

  function isPlaying() {
    const state = navigator.mediaSession && navigator.mediaSession.playbackState;
    if (state === 'playing') return true;
    if (state === 'paused') return false;
    const media = currentMedia();
    return Boolean(media && !media.paused && !media.ended);
  }

  // Позиция воспроизведения в секундах: точнее всего — у самого аудиоэлемента,
  // иначе — из последнего setPositionState с поправкой на прошедшее время
  function readPosition() {
    const media = currentMedia();
    if (media && Number.isFinite(media.currentTime) && media.currentTime > 0) {
      return {
        position: media.currentTime,
        playing: !media.paused,
        rate: media.playbackRate || 1,
        source: 'аудиоэлемент',
      };
    }
    if (positionState) {
      const playing = isPlaying();
      const elapsed = playing ? ((Date.now() - positionState.at) / 1000) * positionState.rate : 0;
      return {
        position: positionState.position + elapsed,
        playing,
        rate: positionState.rate,
        source: 'mediaSession',
      };
    }
    return null;
  }

  // Как плеер отдаёт звук — для строки позиции в «Диагностике»
  function readMode() {
    const media = currentMedia();
    const src = String((media && (media.currentSrc || media.src)) || '');
    if (!src) return null;
    return src.startsWith('blob:') ? 'MediaSource' : 'прямой файл';
  }

  const trackKey = (track) => (track
    ? String(track.artist).split(',')[0].trim() + ' — ' + track.title
    : '').toLowerCase();

  function post(message) {
    window.postMessage({ source: PAGE, ...message }, '*');
  }

  function postState() {
    const track = readTrack();
    const pos = readPosition();
    post({
      kind: 'state',
      key: trackKey(track),
      track,
      pos: pos ? { ...pos, mode: readMode() } : null,
    });
  }

  // Плеер выбирает «прямой файл», если браузер умеет играть его сам. Заставляем его
  // перейти на MediaSource: сообщаем, что MP4/AAC напрямую не поддерживается. Обычный mp3
  // не трогаем — запасной вариант воспроизведения остаётся.
  function forceMediaSourceMode() {
    if (window.__ylMseForced) return;
    window.__ylMseForced = true;
    try {
      const originalCanPlayType = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type) {
        const t = String(type || '').toLowerCase();
        if (t.includes('audio/mp4') || t.includes('audio/aac') || t.includes('audio/x-m4a')) return '';
        return originalCanPlayType.apply(this, arguments);
      };
    } catch {
      // страница может запретить — тогда останется прежний режим
    }
    try {
      const originalDecodingInfo = navigator.mediaCapabilities && navigator.mediaCapabilities.decodingInfo;
      if (originalDecodingInfo) {
        navigator.mediaCapabilities.decodingInfo = function (configuration) {
          const contentType = String((configuration && configuration.audio && configuration.audio.contentType) || '').toLowerCase();
          return originalDecodingInfo.apply(this, arguments).then((result) => {
            if (contentType.includes('audio/mp4') || contentType.includes('audio/aac') || contentType.includes('audio/x-m4a')) {
              return { ...result, supported: false };
            }
            return result;
          });
        };
      }
    } catch {
      // не критично
    }
  }

  // Сразу, до скриптов плеера: чтобы выбор источника уже шёл через MediaSource
  forceMediaSourceMode();

  // --- Сбор звука: те же данные, что плеер отдаёт в MediaSource ---
  // В Firefox это делается хуками через wrappedJSObject, здесь — обычным переопределением
  // прототипов в мире страницы. Сегменты разбирает mp4.js (загружается перед этим скриптом).

  const mseRecords = [];
  const mseRecordOf = new WeakMap();
  let mseCounter = 0;
  const MSE_RECORDS_LIMIT = 20;

  function copyBytes(data) {
    if (!data) return new Uint8Array(0);
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    return new Uint8Array(0);
  }

  try {
    const originalAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mime) {
      const buffer = originalAddSourceBuffer.apply(this, arguments);
      const record = {
        id: ++mseCounter,
        mime: String(mime),
        appends: 0,
        bytes: 0,
        collector: typeof Mp4Collector === 'function' ? new Mp4Collector() : null,
        collectError: null,
      };
      mseRecordOf.set(buffer, record);
      mseRecords.push(record);
      // При перемотке плеер может создавать новый буфер на каждый шаг
      if (mseRecords.length > MSE_RECORDS_LIMIT) mseRecords.shift();
      return buffer;
    };

    const originalAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      const record = mseRecordOf.get(this);
      if (record) {
        try {
          const chunk = copyBytes(data);
          record.appends++;
          record.bytes += chunk.length;
          if (record.collector) record.collector.feed(chunk);
        } catch (e) {
          record.collectError = String((e && e.message) || e);
        }
      }
      return originalAppendBuffer.apply(this, arguments);
    };
  } catch {
    // страница может не дать переопределить — тогда сбор звука недоступен
  }

  // Собранные сегменты: только буферы с номером не меньше fromId — чтобы не смешать треки
  function collectCoverage(fromId = 0) {
    if (typeof mp4MergeSegments !== 'function') return null;
    const collectors = mseRecords.filter((r) => r.id >= fromId)
      .map((r) => r.collector).filter(Boolean);
    return mp4Coverage(mp4MergeSegments(collectors));
  }

  function collectState(fromId = 0) {
    const media = currentMedia();
    const coverage = collectCoverage(fromId);
    // Длительность берём у элемента; если плеер её ещё не сообщил — по собранным сегментам
    const mediaDuration = media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
    const records = mseRecords.filter((r) => r.id >= fromId);
    return {
      mode: readMode(),
      duration: mediaDuration
        ? Number(mediaDuration.toFixed(1))
        : coverage && coverage.total ? Number(coverage.total.toFixed(1)) : null,
      position: media && Number.isFinite(media.currentTime) ? Number(media.currentTime.toFixed(1)) : null,
      paused: media ? media.paused : true,
      src: media ? String(media.currentSrc || media.src || '') : null,
      buffers: records.length,
      lastId: mseRecords.length ? mseRecords[mseRecords.length - 1].id : 0,
      appends: records.reduce((sum, r) => sum + r.appends, 0),
      bytes: records.reduce((sum, r) => sum + r.bytes, 0),
      coverage: coverage
        ? {
          until: Number(coverage.until.toFixed(2)),
          total: Number(coverage.total.toFixed(2)),
          gaps: coverage.gaps,
          count: coverage.count,
        }
        : null,
      errors: mseRecords.map((r) => r.collectError).filter(Boolean).slice(0, 3),
    };
  }

  // Инициализирующий сегмент + все медиасегменты по порядку — готовый fMP4 для расшифровки
  function collectBytes(fromId = 0) {
    if (typeof mp4MergeSegments !== 'function') return null;
    const collectors = mseRecords.filter((r) => r.id >= fromId)
      .map((r) => r.collector).filter(Boolean);
    const segments = mp4MergeSegments(collectors);
    const withInit = collectors.find((c) => c.init);
    if (!withInit || !segments.length) return null;
    return concatBytes([withInit.init, ...segments.map((s) => s.bytes)]);
  }

  function seekTo(time) {
    const media = currentMedia();
    if (!media) return false;
    try {
      media.currentTime = time;
      return true;
    } catch {
      return false;
    }
  }

  // --- Управление воспроизведением ---

  function callHandler(action, details) {
    const handler = actionHandlers[action];
    if (typeof handler !== 'function') return false;
    try {
      handler(details);
      return true;
    } catch {
      return false;
    }
  }

  async function pausePlayback() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const media = currentMedia();
      if (!callHandler('pause', { action: 'pause' }) && media) media.pause();
      await sleep(600);
      if (!isPlaying()) return true;
      if (media) media.pause();
    }
    return false;
  }

  async function resumePlayback() {
    const media = currentMedia();
    if (holdPosition !== null && holdPosition <= REWIND_LIMIT_S) {
      if (!callHandler('seekto', { action: 'seekto', seekTime: 0, fastSeek: false }) && media) {
        media.currentTime = 0;
      }
    }
    if (!callHandler('play', { action: 'play' }) && media) media.play().catch(() => {});
    // Если обработчик не сработал, включаем сам элемент
    await sleep(500);
    if (!isPlaying() && media) media.play().catch(() => {});
    holdPosition = null;
  }

  async function startHold() {
    const startedAt = Date.now();
    while (!isPlaying() && Date.now() - startedAt < WAIT_PLAYING_MS) await sleep(100);
    if (!isPlaying()) return;
    await sleep(SETTLE_MS);
    const pos = readPosition();
    holdPosition = pos ? pos.position : null;
    await pausePlayback();
  }

  // --- Перехват ответов плеера (замена webRequest) ---

  // Ссылка на файл с текстом → номер трека, для которого её выдал API
  const pendingLyrics = new Map();

  const requestUrl = (input) => {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return null;
  };

  const cleanUrl = (url) => String(url).split('#')[0];

  // Треки с их изданиями — то, из чего фон выбирает год альбома
  function trackYears(item) {
    const albums = (item.albums || [])
      .filter((album) => album && album.year && album.title)
      .map((album) => ({ album: String(album.title), year: album.year }));
    if (!albums.length) return null;
    return {
      id: Number(item.id) || null,
      artist: (item.artists || []).map((a) => (a && a.name) || '').join(', '),
      title: item.title,
      albums,
    };
  }

  // Обход JSON в поисках треков: у них есть название, исполнители и список альбомов
  function collectTracks(root) {
    const found = [];
    const stack = [root];
    let budget = 200000; // предохранитель на очень большие ответы
    while (stack.length && budget-- > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (const value of node) stack.push(value);
        continue;
      }
      if (typeof node.title === 'string' && Array.isArray(node.albums) && Array.isArray(node.artists)) {
        const track = trackYears(node);
        if (track) found.push(track);
      }
      for (const key in node) {
        const value = node[key];
        if (value && typeof value === 'object') stack.push(value);
      }
    }
    return found;
  }

  function handleJson(url, data) {
    const tracks = collectTracks(data);
    if (tracks.length) post({ kind: 'ym-tracks', tracks });
  }

  function handleLyricsApi(trackId, data) {
    const result = (data && (data.result || data)) || {};
    if (result.downloadUrl) {
      pendingLyrics.set(cleanUrl(result.downloadUrl), trackId);
      post({ kind: 'ym-link', trackId });
    } else {
      post({ kind: 'ym-no-lyrics', trackId });
    }
  }

  // Разбор ответа, тело которого уже прочитано (fetch или XHR)
  function handleText(url, text) {
    if (typeof url !== 'string' || typeof text !== 'string') return;
    const clean = cleanUrl(url);

    const trackId = pendingLyrics.get(clean);
    if (trackId !== undefined) {
      pendingLyrics.delete(clean);
      post({ kind: 'ym-lyrics', trackId, text });
      return;
    }

    // Дальше — только ответы API Яндекса
    if (!url.includes('api.music.yandex.')) return;
    if (text.length > MAX_JSON_BYTES) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    const lyricsMatch = url.match(/\/tracks\/([^/?#]+)\/lyrics/);
    if (lyricsMatch) {
      post({ kind: 'ym-request', trackId: lyricsMatch[1] });
      handleLyricsApi(lyricsMatch[1], data);
      return;
    }
    handleJson(url, data);
  }

  // fetch: копию ответа читаем отдельно, страница получает свой поток нетронутым
  try {
    const originalFetch = window.fetch;
    if (typeof originalFetch === 'function') {
      window.fetch = function (input, init) {
        const result = originalFetch.apply(this, arguments);
        try {
          const url = requestUrl(input);
          if (url) {
            result.then((response) => {
              if (!response || typeof response.clone !== 'function') return;
              response.clone().text().then((text) => handleText(url, text)).catch(() => {});
            }, () => {});
          }
        } catch {
          // перехват не должен мешать запросу
        }
        return result;
      };
    }
  } catch {
    // страница может не дать переопределить fetch
  }

  // XMLHttpRequest: запоминаем адрес в open, ответ читаем по load
  try {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__ylUrl = url;
      return originalOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const url = this.__ylUrl;
      if (url) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') {
              handleText(url, this.responseText);
            }
          } catch {
            // ответ без текста — пропускаем
          }
        });
      }
      return originalSend.apply(this, arguments);
    };
  } catch {
    // страница может не дать переопределить XHR
  }

  // --- Команды от content script ---

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== EXT || data.kind !== 'command') return;
    if (data.command === 'hold') startHold();
    else if (data.command === 'force-mse') forceMediaSourceMode();
    else if (data.command === 'release') resumePlayback();
    else if (data.command === 'position') postState();
    else if (data.command === 'pause') pausePlayback();
    else if (data.command === 'play') resumePlayback();
    else if (data.command === 'seek') seekTo(data.time);
    else if (data.command === 'collect-state') {
      post({ kind: 'collect-state', id: data.id, state: collectState(data.fromId || 0) });
    } else if (data.command === 'collect-bytes') {
      // Байты передаём как есть: postMessage копирует типизированный массив
      post({ kind: 'collect-bytes', id: data.id, bytes: collectBytes(data.fromId || 0) });
    } else if (data.command === 'fetch-audio') {
      // Просим страницу скачать файл сама: её запрос проходит через service worker плеера,
      // который отдаёт уже расшифрованный звук
      (async () => {
        try {
          // Для CDN (mds.yandex.net) куки не нужны — подпись уже в адресе, а с include
          // запрос падает на CORS
          const isMds = /(^|\.)mds\.yandex\.net$/.test((() => {
            try { return new URL(data.url).hostname; } catch { return ''; }
          })());
          const res = await fetch(data.url, { credentials: isMds ? 'omit' : 'include' });
          const buffer = await res.arrayBuffer();
          post({
            kind: 'audio-bytes',
            id: data.id,
            status: res.status,
            bytes: new Uint8Array(buffer),
            contentType: res.headers.get('content-type') || '',
            range: res.headers.get('content-range') || '',
          });
        } catch (e) {
          post({ kind: 'audio-bytes', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    } else if (data.command === 'fetch-text') {
      // Текстовый ответ (например, XML с подписью ссылки на файл)
      (async () => {
        try {
          const isMds = /(^|\.)mds\.yandex\.net$/.test((() => {
            try { return new URL(data.url).hostname; } catch { return ''; }
          })());
          const res = await fetch(data.url, { credentials: isMds ? 'omit' : 'include' });
          const text = await res.text();
          post({ kind: 'text-response', id: data.id, status: res.status, text: text.slice(0, 2000) });
        } catch (e) {
          post({ kind: 'text-response', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    } else if (data.command === 'download-info') {
      // Список вариантов потока для трека: у Яндекса есть и mp3, и aac, и flac
      (async () => {
        try {
          const url = 'https://api.music.yandex.ru/tracks/'
            + encodeURIComponent(data.trackId) + '/download-info';
          const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // не JSON — покажем начало ответа в диагностике
          }
          post({
            kind: 'download-info',
            id: data.id,
            status: res.status,
            json,
            snippet: text.slice(0, 400),
          });
        } catch (e) {
          post({ kind: 'download-info', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    }
  });

  setInterval(postState, POLL_MS);
  postState();
})();
