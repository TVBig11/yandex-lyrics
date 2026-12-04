// Боковая панель: показывает трек, его текст и перевод, которые фоновый скрипт
// сохранил в storage.local.

const $ = (id) => document.getElementById(id);

const STATE_LABELS = {
  playing: 'Играет',
  paused: 'Пауза',
};

function lyricsMessage(lyrics) {
  switch (lyrics && lyrics.status) {
    case 'loading':
      return lyrics.via ? 'В LRCLIB текста нет, ищу через DeepSeek…' : 'Ищу текст…';
    case 'notfound':
      return 'Текст не найден ни в LRCLIB, ни через DeepSeek.';
    case 'instrumental':
      return 'Инструментальная композиция — без слов.';
    case 'error':
      return 'Не удалось получить текст: ' + lyrics.error;
    default:
      return '';
  }
}

function translationMessage(translation) {
  switch (translation && translation.status) {
    case 'loading':
      return 'Перевожу через DeepSeek…';
    case 'error':
      return 'Перевод не удался: ' + translation.error;
    case 'skip':
      return 'Песня на русском — перевод не нужен.';
    case 'done':
      return translation.missing ? `Для строк без перевода DeepSeek его не прислал (${translation.missing}).` : '';
    default:
      return '';
  }
}

function sourceLabel(lyrics) {
  const timings = lyrics.whisper ? ` · тайминги Whisper (${lyrics.whisper})` : lyrics.synced ? ' · с таймингами' : '';
  if (lyrics.source === 'DeepSeek') return 'Текст: DeepSeek, найден в интернете — может быть неточным' + timings;
  return 'Текст: ' + lyrics.source + timings;
}

// Кнопка «Тайминги» и ход расчёта (whisper/timings.js)
function renderTimings(nowPlaying) {
  const timings = nowPlaying && nowPlaying.timings;
  const running = Boolean(timings && timings.status === 'running');
  $('timings').hidden = !PLATFORM.timings || !sidebarSettings.whisperTimings || !nowPlaying || !nowPlaying.track;
  $('timings').disabled = running;
  const status = $('timings-status');
  status.textContent = timings ? timings.text : '';
  status.className = 'timings-status' + (timings && timings.status === 'error' ? ' error' : '');
}

// Текст перерисовываем, только когда он сам или перевод изменились, а не при каждой паузе
let renderedLyrics;

function renderLyrics(lyrics, translation) {
  const key = JSON.stringify([lyrics, translation, sidebarSettings.karaoke]);
  if (key === renderedLyrics) return;
  renderedLyrics = key;

  const container = $('lyrics');
  container.replaceChildren();
  lineEls = [];
  activeIndex = -1;
  $('lyrics-status').textContent = lyricsMessage(lyrics);

  const source = $('lyrics-source');
  if (!lyrics || lyrics.status !== 'found') {
    source.textContent = '';
    $('translation-status').textContent = '';
    return;
  }
  source.textContent = sourceLabel(lyrics);
  source.className = 'lyrics-source' + (lyrics.unverified ? ' unverified' : '');
  $('translation-status').textContent = translationMessage(translation);

  const karaoke = sidebarSettings.karaoke && lyrics.synced;
  container.classList.toggle('synced', Boolean(karaoke));

  const translated = translation && translation.status === 'done' ? translation.lines : [];
  lyrics.lines.forEach((line, i) => {
    const div = document.createElement('div');
    const entry = { el: div, time: line.time, words: [] };
    if (!line.text) {
      div.className = 'gap';
    } else {
      div.className = 'line';
      const orig = document.createElement('div');
      orig.className = 'orig';
      if (karaoke && line.words) {
        div.classList.add('has-words');
        for (const word of line.words) {
          const span = document.createElement('span');
          span.className = 'w';
          span.textContent = word.text;
          orig.append(span);
          entry.words.push({ el: span, time: word.time });
        }
      } else {
        orig.textContent = line.text;
      }
      div.append(orig);
      if (translated[i]) {
        const tr = document.createElement('div');
        tr.className = 'tr';
        tr.textContent = translated[i];
        div.append(tr);
      }
    }
    container.append(div);
    if (karaoke && typeof line.time === 'number') lineEls.push(entry);
  });
  scheduleHighlight();
}

// --- Подсветка по таймингам ---

// После того как пользователь сам прокрутил текст, столько не прокручиваем его автоматически
const USER_SCROLL_PAUSE_MS = 5000;

let lineEls = [];    // строки с таймингами: [{ el, time, words: [{ el, time }] }]
let activeIndex = -1;
let sample = null;   // последняя позиция от плеера: { key, position, playing, rate, at, source }
let userScrolledAt = 0;
let rafId = 0;

// Тот же ключ трека, что в background.js и content.js
function trackKey(track) {
  return track ? (String(track.artist).split(',')[0].trim() + ' — ' + track.title).toLowerCase() : '';
}

function currentPosition() {
  if (!sample || !lastNowPlaying || sample.key !== trackKey(lastNowPlaying.track)) return null;
  const elapsed = sample.playing ? ((Date.now() - sample.at) / 1000) * sample.rate : 0;
  return sample.position + elapsed;
}

function updateHighlight() {
  rafId = 0;
  const pos = currentPosition();
  if (pos === null || !lineEls.length) return;

  let idx = -1;
  for (let i = 0; i < lineEls.length && lineEls[i].time <= pos; i++) idx = i;

  if (idx !== activeIndex) {
    lineEls.forEach((line, i) => {
      line.el.classList.toggle('past', i < idx);
      line.el.classList.toggle('active', i === idx);
    });
    activeIndex = idx;
    const active = lineEls[idx];
    if (active && active.el.classList.contains('line') && sidebarSettings.autoScroll
        && Date.now() - userScrolledAt > USER_SCROLL_PAUSE_MS) {
      active.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  const active = lineEls[idx];
  if (active) {
    for (const word of active.words) word.el.classList.toggle('sung', word.time <= pos);
  }
  if (sample.playing) rafId = requestAnimationFrame(updateHighlight);
}

function scheduleHighlight() {
  if (!rafId && lineEls.length) rafId = requestAnimationFrame(updateHighlight);
}

for (const type of ['wheel', 'touchmove', 'keydown']) {
  window.addEventListener(type, () => { userScrolledAt = Date.now(); }, { passive: true });
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type !== 'position' || !lastNowPlaying || !sender.tab || sender.tab.id !== lastNowPlaying.tabId) return;
  sample = msg;
  $('position-debug').textContent =
    `Позиция: ${msg.position.toFixed(1)} с, ${msg.playing ? 'играет' : 'пауза'} (источник: ${msg.source})`
    + (msg.mode ? ` · режим: ${msg.mode}` : '')
    + ` · выделение: ${getComputedStyle(document.body).getPropertyValue('-moz-user-select')
      || getComputedStyle(document.body).getPropertyValue('user-select') || '?'}`;
  scheduleHighlight();
});

// В диагностике вместо строк текста и перевода показываем только их количество
function debugView(nowPlaying) {
  const view = { ...nowPlaying };
  for (const field of ['lyrics', 'translation']) {
    const value = nowPlaying[field];
    if (value && value.lines) {
      const { lines, ...rest } = value;
      view[field] = { ...rest, lineCount: lines.length };
    }
  }
  return view;
}

let sidebarSettings = { ...DEFAULT_SETTINGS };
let lastNowPlaying = null;

function render(nowPlaying) {
  // Панель открыли (или музыка переехала в другую вкладку) — попросим плеер прислать позицию,
  // даже если трек стоит на паузе
  if (nowPlaying && (!lastNowPlaying || lastNowPlaying.tabId !== nowPlaying.tabId)) {
    browser.tabs.sendMessage(nowPlaying.tabId, { type: 'get-position' }).catch(() => {});
  }
  lastNowPlaying = nowPlaying || null;
  $('debug').textContent = nowPlaying ? JSON.stringify(debugView(nowPlaying), null, 2) : 'нет данных';

  const track = nowPlaying && nowPlaying.track;
  $('empty').hidden = Boolean(track);
  $('now').hidden = !track;
  $('refresh').hidden = !track;
  renderTimings(nowPlaying);
  if (!track) return;

  $('title').textContent = track.title;
  $('artist').textContent = track.artist;
  // Год альбома идёт после названия: «Альбом · 2003» (см. album-year.js)
  $('album').textContent = [track.album, nowPlaying.albumYear].filter(Boolean).join(' · ');

  const state = $('state');
  state.textContent = STATE_LABELS[track.playbackState] || '';
  state.className = 'state ' + track.playbackState;

  const cover = $('cover');
  if (track.artwork) {
    cover.src = track.artwork;
    cover.hidden = false;
  } else {
    cover.removeAttribute('src');
    cover.hidden = true;
  }

  renderLyrics(nowPlaying.lyrics, nowPlaying.translation);
}

function applySettings(settings) {
  sidebarSettings = settings;
  document.documentElement.style.setProperty('--lyrics-size', settings.fontSize + 'px');
  renderTimings(lastNowPlaying);
  // Подсветку включили или выключили — текст нужно перестроить
  if (lastNowPlaying && lastNowPlaying.track) renderLyrics(lastNowPlaying.lyrics, lastNowPlaying.translation);
}

$('refresh').addEventListener('click', () => {
  browser.runtime.sendMessage({ type: 'refresh' });
});
$('timings').addEventListener('click', () => {
  $('timings').disabled = true; // до ответа фонового скрипта, чтобы не запустить расчёт дважды
  browser.runtime.sendMessage({ type: 'make-timings' });
});
$('settings').addEventListener('click', () => {
  browser.runtime.openOptionsPage();
});
$('copy-debug').addEventListener('click', async () => {
  const button = $('copy-debug');
  try {
    await navigator.clipboard.writeText(
      [$('position-debug').textContent, $('decode-result').textContent, $('debug').textContent].join('\n'));
    button.textContent = 'Скопировано ✓';
  } catch {
    button.textContent = 'Не удалось скопировать';
  }
  setTimeout(() => { button.textContent = 'Скопировать диагностику'; }, 1500);
});

// Разведка для таймингов по звуку: получается ли расшифровать звук, загруженный плеером
$('decode-test').addEventListener('click', async () => {
  const result = $('decode-result');
  if (!lastNowPlaying) {
    result.textContent = 'Нет вкладки с Яндекс Музыкой.';
    return;
  }
  result.textContent = 'Расшифровываю…';
  try {
    let r = await browser.tabs.sendMessage(lastNowPlaying.tabId, { type: 'audio-decode-test' });
    let mode = 'MediaSource';
    // Трек играет прямым файлом — его перехватывает и расшифровывает фоновый скрипт
    if (r && r.mode === 'direct') {
      mode = 'прямой файл';
      r = await browser.runtime.sendMessage({ type: 'direct-decode-test', src: r.src });
    }
    if (!r) result.textContent = 'Вкладка не ответила.';
    else if (!r.ok) result.textContent = `Расшифровать не получилось (${mode}): ${r.error}`;
    else {
      const track = lastNowPlaying.track && lastNowPlaying.track.duration;
      result.textContent = `Расшифровано (${mode}): ${r.decodedSeconds} с звука из ${r.trackSeconds ?? track ?? '?'} с трека `
        + `(${r.input}, ${r.sampleRate} Гц, каналов: ${r.channels}, громкость ${r.rms}, за ${r.tookMs} мс)`;
    }
  } catch (e) {
    result.textContent = 'Ошибка: ' + e.message;
  }
});

// Разведка: собрать трек MediaSource перемоткой на паузе; ход сбора виден в «Диагностике»
$('seek-collect').addEventListener('click', async () => {
  const result = $('decode-result');
  if (!lastNowPlaying) {
    result.textContent = 'Нет вкладки с Яндекс Музыкой.';
    return;
  }
  result.textContent = 'Собираю трек перемоткой… (ход — в audioDebug.mse.seekCollect)';
  try {
    const r = await browser.tabs.sendMessage(lastNowPlaying.tabId, { type: 'seek-collect' });
    if (!r) result.textContent = 'Вкладка не ответила.';
    else if (r.ok) {
      result.textContent = `Собрано перемоткой: ${r.decodedSeconds} с звука из ${r.trackSeconds} с трека за ${r.tookMs} мс `
        + `(шагов ${r.steps}, пропусков ${r.gaps}, ${r.input}, громкость ${r.rms})`;
    } else {
      result.textContent = 'Собрать не получилось: ' + r.error
        + (r.steps !== undefined ? ` (шагов ${r.steps}, собрано до ${r.collectedUntil} с из ${r.trackSeconds} с)` : '');
    }
  } catch (e) {
    result.textContent = 'Ошибка: ' + e.message;
  }
});

$('whisper-test').addEventListener('click', () => {
  browser.tabs.create({ url: browser.runtime.getURL('whisper/whisper-test.html') });
});

// В Chrome-сборке сбора звука и Whisper пока нет — прячем связанные кнопки
if (!PLATFORM.timings) {
  for (const id of ['decode-test', 'seek-collect', 'whisper-test', 'decode-result']) {
    const el = $(id);
    if (el) el.hidden = true;
  }
}

loadSettings()
  .then(applySettings)
  .then(() => browser.storage.local.get('nowPlaying'))
  .then((data) => render(data.nowPlaying));

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.nowPlaying) render(changes.nowPlaying.newValue);
  if (changes.settings) applySettings({ ...DEFAULT_SETTINGS, ...changes.settings.newValue });
});
