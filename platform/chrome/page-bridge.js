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

  // Какие аудио-запросы недавно проходили через страницу (для диагностики)
  function recentAudioUrls() {
    const fromTiming = [];
    try {
      for (const entry of performance.getEntriesByType('resource')) {
        if (/log\.strm/.test(entry.name)) continue;
        if (/file-info|download-info|music-v2\/(crypt|raw)|\/get-mp3\/|ysign|strm\.yandex/.test(entry.name)) {
          fromTiming.push(String(entry.name).slice(0, 180));
        }
      }
    } catch {
      // performance может быть недоступен
    }
    return [...new Set([...seenAudioUrls, ...fromTiming])].slice(-6);
  }

  // Полные адреса raw-потоков: их можно скачать без ключа
  function recentRawUrls() {
    const found = [];
    try {
      for (const entry of performance.getEntriesByType('resource')) {
        if (/music-v2\/raw\//.test(entry.name)) found.push(String(entry.name));
      }
    } catch {
      // performance может быть недоступен
    }
    return [...new Set(found)].slice(-3);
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
      // Данные о файле из get-file-info: url и ключ AES-CTR для encraw.
      // Берём источник именно текущего трека: плеер запрашивает файлы заранее.
      audio: (() => {
        const currentId = currentTrackId();
        const byCurrent = currentId ? (sourcesByTrack.get(currentId) || []) : audioSources;
        return {
          endpoint: audioSourceEndpoint,
          trackId: audioSourceTrackId,
          currentTrackId: currentId,
          count: byCurrent.length,
          hasKey: byCurrent.some((e) => e.key),
          source: byCurrent[0] || null,
          raw: recentRawUrls(),
          seen: recentAudioUrls(),
        };
      })(),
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
    if (tracks.length) {
      rememberTracks(tracks);
      post({ kind: 'ym-tracks', tracks });
    }
  }

  // Данные о файле трека (url + ключ AES-CTR для encraw). По ним можно скачать
  // и расшифровать поток самим, даже если плеер играет его «прямым файлом».
  let audioSources = [];
  let audioSourceEndpoint = '';
  let audioSourceTrackId = '';
  // Источники по id трека: плеер любит запрашивать файл заранее, для другого трека
  const sourcesByTrack = new Map();
  // Треки из ответов API — по ним определяем id играющего сейчас
  const knownTracks = new Map();
  // Адреса потоков, которые удалось увидеть в ответах API — для диагностики
  let seenAudioUrls = [];

  // Запоминаем треки из ответов API, чтобы найти id текущего по mediaSession
  function rememberTracks(tracks) {
    for (const track of tracks) {
      if (!track || !track.id) continue;
      knownTracks.set(String(track.id), track);
    }
    if (knownTracks.size > 1000) {
      const keys = [...knownTracks.keys()].slice(0, 200);
      for (const key of keys) knownTracks.delete(key);
    }
  }

  // id трека, который играет сейчас: сопоставляем название и исполнителя
  function currentTrackId() {
    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    if (!md || !md.title) return null;
    const title = String(md.title).toLowerCase().replace(/ё/g, 'е').trim();
    const artist = String(md.artist || '').split(',')[0].toLowerCase().replace(/ё/g, 'е').trim();
    let found = null;
    for (const track of knownTracks.values()) {
      if (String(track.title || '').toLowerCase().replace(/ё/g, 'е').trim() !== title) continue;
      if (artist) {
        const trackArtist = String(track.artist || '').split(',')[0].toLowerCase().replace(/ё/g, 'е').trim();
        if (trackArtist && trackArtist !== artist) continue;
      }
      found = String(track.id);
    }
    return found;
  }

  // Строки-адреса аудио в любом JSON от плеера
  function findAudioUrls(root) {
    const found = [];
    const stack = [root];
    let budget = 200000;
    while (stack.length && budget-- > 0) {
      const node = stack.pop();
      if (typeof node === 'string') {
        if (/music-v2\/(crypt|raw)|\/get-mp3\/|\/get-file-info/.test(node)) found.push(node);
        continue;
      }
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (const value of node) stack.push(value);
        continue;
      }
      for (const key in node) stack.push(node[key]);
    }
    return [...new Set(found)].slice(0, 3).map((url) => String(url).slice(0, 180));
  }

  // Обход JSON в поисках объектов с адресом файла и признаками потока
  function collectFileEntries(root) {
    const found = [];
    const stack = [root];
    let budget = 200000;
    while (stack.length && budget-- > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (const value of node) stack.push(value);
        continue;
      }
      const urls = Array.isArray(node.urls)
        ? node.urls.filter((u) => typeof u === 'string')
        : (typeof node.url === 'string' ? [node.url] : []);
      if (urls.length && (node.key || node.transport || node.codec)) {
        found.push({
          url: urls[0],
          key: node.key ? String(node.key) : null,
          codec: node.codec ? String(node.codec) : '',
          transport: node.transport ? String(node.transport) : '',
          bitrate: Number(node.bitrate) || 0,
          quality: node.quality ? String(node.quality) : '',
        });
      }
      for (const key in node) {
        const value = node[key];
        if (value && typeof value === 'object') stack.push(value);
      }
    }
    return found;
  }

  function handleFileInfo(url, data) {
    const entries = collectFileEntries(data);
    // Сначала варианты с ключом, затем более простые кодеки: mp3/aac декодируются точно
    const rank = (e) => (e.codec === 'mp3' ? 0 : e.codec.includes('aac') ? 1 : e.codec.includes('flac') ? 2 : 3);
    entries.sort((a, b) => (b.key ? 1 : 0) - (a.key ? 1 : 0) || rank(a) - rank(b));
    audioSourceEndpoint = url.includes('get-file-info') ? 'get-file-info'
      : url.includes('file-info') ? 'file-info' : 'download-info';
    const trackMatch = url.match(/[?&]trackId=([^&]+)/)
      || url.match(/\/tracks\/([^/?#]+)\/download-info/);
    audioSourceTrackId = trackMatch ? decodeURIComponent(trackMatch[1]) : '';
    if (entries.length) {
      audioSources = entries;
      if (audioSourceTrackId) sourcesByTrack.set(audioSourceTrackId, entries);
    }
    post({
      kind: 'audio-sources',
      endpoint: audioSourceEndpoint,
      trackId: audioSourceTrackId,
      count: entries.length,
      hasKey: entries.some((e) => e.key),
      codecs: entries.map((e) => e.codec).filter(Boolean).slice(0, 4),
    });
  }

  // Свой запрос get-file-info: подпись HMAC-SHA256 и cookies страницы.
  // Так не зависим от того, запрашивал ли плеер файл — он кэширует ответы.
  const FILE_INFO_SIGN_KEY = '7tvSmFbyf5hJnIHhCimDDD';
  const FILE_INFO_CLIENT = 'YandexMusicWebNext/1.0.0';

  function apiDomain() {
    const m = location.host.match(/music\.yandex\.([a-z]+)/i);
    return m && m[1] ? `api.music.yandex.${m[1]}` : 'api.music.yandex.ru';
  }

  async function fileInfoSign(message) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(FILE_INFO_SIGN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const buffer = await crypto.subtle.sign('HMAC', key, enc.encode(message));
    return btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/=+$/, '');
  }

  // transport=raw — незашифрованный поток, ключ не нужен
  async function fetchRawFileInfo(trackId) {
    const ts = Math.floor(Date.now() / 1000);
    const quality = 'hq';
    const codecs = ['mp3'];
    const transport = 'raw';
    const sign = await fileInfoSign(`${ts}${trackId}${quality}${codecs.join('')}${transport}`);
    const url = `https://${apiDomain()}/get-file-info?ts=${ts}`
      + `&trackId=${encodeURIComponent(trackId)}&quality=${quality}`
      + `&codecs=${encodeURIComponent(codecs.join(','))}&transports=${transport}`
      + `&sign=${encodeURIComponent(sign)}`;
    const res = await fetch(url, {
      credentials: 'include',
      headers: {
        accept: 'application/json',
        'X-Yandex-Music-Client': FILE_INFO_CLIENT,
        'X-Yandex-Music-Without-Invocation-Info': '1',
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // сервер вернул не JSON
    }
    const root = json && (json.result || json);
    const info = root && root.downloadInfo;
    let fileUrl = info && info.url ? String(info.url) : null;
    if (fileUrl) {
      try {
        fileUrl = decodeURIComponent(fileUrl);
      } catch {
        // оставим как есть
      }
    }
    return {
      status: res.status,
      info: info ? {
        url: fileUrl,
        codec: info.codec || '',
        transport: info.transport || '',
        key: info.key || null,
      } : null,
      snippet: text.slice(0, 300),
    };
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

    // Дальше — только ответы Яндекса (API и сам сайт)
    if (!/yandex\.(ru|com|by|kz|uz|net)\//.test(url)) return;
    if (text.length > MAX_JSON_BYTES) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    // Адреса потоков, которые плеер получает от API — пригодятся в диагностике
    const audioUrls = findAudioUrls(data);
    if (audioUrls.length) {
      seenAudioUrls = audioUrls;
      post({ kind: 'audio-urls', urls: seenAudioUrls });
    }
    const lyricsMatch = url.match(/\/tracks\/([^/?#]+)\/lyrics/);
    if (lyricsMatch) {
      post({ kind: 'ym-request', trackId: lyricsMatch[1] });
      handleLyricsApi(lyricsMatch[1], data);
      return;
    }
    // Данные о файле: отсюда возьмём ключ расшифровки encraw
    if (/file-info|download-info/.test(url)) {
      handleFileInfo(url, data);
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
            } else if (this.responseType === 'json' && this.response) {
              handleText(url, JSON.stringify(this.response));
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
    else if (data.command === 'pause') pausePlayback();
    else if (data.command === 'play') resumePlayback();
    else if (data.command === 'seek') seekTo(data.time);
    else if (data.command === 'collect-state') {
      post({ kind: 'collect-state', id: data.id, state: collectState(data.fromId || 0) });
    } else if (data.command === 'collect-bytes') {
      // Байты передаём как есть: postMessage копирует типизированный массив
      post({ kind: 'collect-bytes', id: data.id, bytes: collectBytes(data.fromId || 0) });
    } else if (data.command === 'audio-source') {
      post({
        kind: 'audio-source',
        id: data.id,
        endpoint: audioSourceEndpoint,
        trackId: audioSourceTrackId,
        count: audioSources.length,
        source: audioSources[0] || null,
      });
    } else if (data.command === 'file-info-self') {
      (async () => {
        try {
          post({ kind: 'file-info-self', id: data.id, ...(await fetchRawFileInfo(data.trackId)) });
        } catch (e) {
          post({ kind: 'file-info-self', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    } else if (data.command === 'download-info') {
      // Старый API: список вариантов файла для трека (может пригодиться, когда get-file-info нет)
      (async () => {
        try {
          const url = 'https://api.music.yandex.net/tracks/'
            + encodeURIComponent(data.trackId) + '/download-info';
          const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // не JSON — покажем начало ответа в диагностике
          }
          post({ kind: 'download-info', id: data.id, status: res.status, json, text: text.slice(0, 400) });
        } catch (e) {
          post({ kind: 'download-info', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    } else if (data.command === 'fetch-audio') {
      // Просим страницу скачать файл сама: её запрос проходит через service worker плеера,
      // который отдаёт уже расшифрованный звук
      (async () => {
        try {
          // Для CDN (mds.yandex.net и подобные) куки не нужны — подпись уже в адресе,
          // а с include запрос падает на CORS. Куки оставляем только своим API и сайту.
          const host = (() => {
            try { return new URL(data.url).hostname; } catch { return ''; }
          })();
          const isOwn = /(^|\.)music\.yandex\.(ru|com|by|kz|uz)$/.test(host)
            || /(^|\.)api\.music\.yandex\.(ru|com|by|kz|uz|net)$/.test(host);
          const res = await fetch(data.url, { credentials: isOwn ? 'include' : 'omit' });
          const buffer = await res.arrayBuffer();
          post({
            kind: 'audio-bytes',
            id: data.id,
            status: res.status,
            bytes: new Uint8Array(buffer),
            contentType: res.headers.get('content-type') || '',
            range: res.headers.get('content-range') || '',
            headers: Object.fromEntries(res.headers.entries()),
          });
        } catch (e) {
          post({ kind: 'audio-bytes', id: data.id, error: String((e && e.message) || e) });
        }
      })();
    }
  });

  setInterval(postState, POLL_MS);
  postState();
})();
