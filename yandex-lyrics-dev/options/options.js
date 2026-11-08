// Страница настроек: каждое изменение сразу сохраняется в storage.local.

const $ = (id) => document.getElementById(id);

const CHECKBOXES = ['yandexLyrics', 'translate', 'holdUntilReady', 'closeDeepSeekTab', 'karaoke', 'autoScroll', 'whisperTimings', 'lrclibLongSearch'];
// Выпадающие списки с текстовыми значениями, которые сохраняются как есть
const SELECTS = ['targetLang', 'whisperModel', 'whisperDevice', 'whisperPrecision', 'whisperBufferCache', 'whisperLanguage'];
// Числовые поля: значение приводится к допустимым пределам
const NUMBERS = {
  lrclibMaxSeconds: LRCLIB_LIMITS.maxSeconds,
  lrclibAttempts: LRCLIB_LIMITS.attempts,
};

// Настройки Whisper доступны, только когда формирование таймингов включено;
// потолок времени поиска — только когда долгий поиск выключен
function updateDisabled(settings) {
  $('targetLang').disabled = !settings.translate;
  $('whisperOptions').disabled = !settings.whisperTimings;
  $('lrclibMaxSeconds').disabled = settings.lrclibLongSearch;
  $('lrclibTimeRow').classList.toggle('disabled', settings.lrclibLongSearch);
}

function fillSelects() {
  for (const [code, lang] of Object.entries(TARGET_LANGUAGES)) {
    $('targetLang').append(new Option(lang.name, code));
  }
  for (const size of FONT_SIZES) {
    const label = size === DEFAULT_SETTINGS.fontSize ? `${size} px (обычный)` : `${size} px`;
    $('fontSize').append(new Option(label, String(size)));
  }
}

let savedTimer;
function showSaved() {
  $('saved').hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('saved').hidden = true; }, 1200);
}

async function save() {
  const settings = await loadSettings();
  for (const id of CHECKBOXES) settings[id] = $(id).checked;
  for (const id of SELECTS) settings[id] = $(id).value;
  settings.fontSize = Number($('fontSize').value);
  for (const [id, limits] of Object.entries(NUMBERS)) {
    settings[id] = clampSetting($(id).value, limits, DEFAULT_SETTINGS[id]);
    // Показываем, к какому значению привелось введённое
    if ($(id).value !== String(settings[id])) $(id).value = String(settings[id]);
  }
  await saveSettings(settings);
  updateDisabled(settings);
  showSaved();
}

function cacheKeys(all) {
  return Object.keys(all).filter((key) => CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

async function showCacheInfo() {
  const count = cacheKeys(await browser.storage.local.get(null)).length;
  $('cacheInfo').textContent = count ? `Сохранено записей: ${count}` : 'Ничего не сохранено';
  $('clearCache').disabled = !count;
}

async function clearCache() {
  if (!confirm('Удалить все сохранённые тексты, переводы и тайминги? Их придётся искать, переводить и рассчитывать заново.')) return;
  await browser.storage.local.remove(cacheKeys(await browser.storage.local.get(null)));
  await showCacheInfo();
}

async function init() {
  fillSelects();
  // В Chrome-сборке перехвата текста Яндекса и таймингов по звуку пока нет — прячем их настройки
  if (!PLATFORM.yandexLyrics) $('sourcesSection').hidden = true;
  if (!PLATFORM.timings) $('timingsSection').hidden = true;
  const settings = await loadSettings();
  for (const id of CHECKBOXES) $(id).checked = settings[id];
  for (const id of SELECTS) $(id).value = settings[id];
  $('fontSize').value = String(settings.fontSize);
  for (const [id, limits] of Object.entries(NUMBERS)) {
    $(id).min = String(limits.min);
    $(id).max = String(limits.max);
    $(id).value = String(clampSetting(settings[id], limits, DEFAULT_SETTINGS[id]));
  }
  updateDisabled(settings);

  for (const id of [...CHECKBOXES, ...SELECTS, ...Object.keys(NUMBERS), 'fontSize']) {
    $(id).addEventListener('change', save);
  }
  $('clearCache').addEventListener('click', clearCache);
  showCacheInfo();
}

init();
