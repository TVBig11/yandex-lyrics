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
    else if (data.command === 'release') resumePlayback();
    else if (data.command === 'position') postState();
  });

  setInterval(postState, POLL_MS);
  postState();
})();
