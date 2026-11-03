// Страница настроек: каждое изменение сразу сохраняется в storage.local.

const $ = (id) => document.getElementById(id);

const CHECKBOXES = ['yandexLyrics', 'translate', 'holdUntilReady', 'closeDeepSeekTab', 'karaoke', 'autoScroll', 'whisperTimings'];
// Выпадающие списки с текстовыми значениями, которые сохраняются как есть
const SELECTS = ['targetLang', 'whisperModel', 'whisperDevice', 'whisperPrecision', 'whisperBufferCache', 'whisperLanguage'];

// Настройки Whisper доступны, только когда формирование таймингов включено
function updateDisabled(settings) {
  $('targetLang').disabled = !settings.translate;
  $('whisperOptions').disabled = !settings.whisperTimings;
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
  const settings = await loadSettings();
  for (const id of CHECKBOXES) $(id).checked = settings[id];
  for (const id of SELECTS) $(id).value = settings[id];
  $('fontSize').value = String(settings.fontSize);
  updateDisabled(settings);

  for (const id of [...CHECKBOXES, ...SELECTS, 'fontSize']) {
    $(id).addEventListener('change', save);
  }
  $('clearCache').addEventListener('click', clearCache);
  showCacheInfo();
}

init();
