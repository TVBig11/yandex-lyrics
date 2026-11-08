// Работает в мире страницы (Chrome, world: MAIN). Читает то, что плеер сам отдаёт
// в navigator.mediaSession (название, исполнитель, альбом, обложку, позицию), и управляет
// воспроизведением через обработчики медиаклавиш, которые регистрирует плеер, — так же,
// как это делает Firefox-версия через wrappedJSObject.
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

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  function post() {
    const track = readTrack();
    const pos = readPosition();
    window.postMessage({
      source: PAGE,
      kind: 'state',
      key: trackKey(track),
      track,
      pos: pos ? { ...pos, mode: readMode() } : null,
    }, '*');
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

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== EXT || data.kind !== 'command') return;
    if (data.command === 'hold') startHold();
    else if (data.command === 'release') resumePlayback();
    else if (data.command === 'position') post();
  });

  setInterval(post, POLL_MS);
  post();
})();
