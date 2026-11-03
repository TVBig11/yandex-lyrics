// Настройки расширения: значения по умолчанию и общий код чтения.
// Подключается в фоновом скрипте, боковой панели и на странице настроек.

const DEFAULT_SETTINGS = {
  yandexLyrics: true,       // брать текст с таймингами у самой Яндекс Музыки
  translate: true,          // переводить текст
  targetLang: 'ru',         // на какой язык
  holdUntilReady: false,    // ставить новый трек на паузу, пока не готовы текст и перевод
  fontSize: 15,             // размер шрифта текста песни в панели, px
  karaoke: true,            // подсвечивать текущую строку (и слова) по таймингам
  autoScroll: true,         // прокручивать текст вслед за песней
  closeDeepSeekTab: false,  // закрывать вкладку DeepSeek после запросов
  // Формирование таймингов по звуку моделью Whisper (экспериментальное, кнопка «Тайминги»)
  whisperTimings: false,
  whisperModel: 'base',       // tiny, base, small
  whisperDevice: 'mixed',     // webgpu, wasm, mixed — кодировщик на видеокарте, декодер на процессоре
  whisperPrecision: 'fp32',   // auto, fp32, fp16, q8, q4
  whisperBufferCache: '',     // кеш буферов WebGPU: '' — по умолчанию, disabled, lazyRelease, simple
  whisperLanguage: '',        // язык песни; '' — Whisper определит сам
  // Поиск в LRCLIB: сколько раз повторять шаг после ответа 503 и есть ли потолок времени
  lrclibAttempts: 6,          // обращений на каждый шаг поиска
  lrclibLongSearch: false,    // долгий поиск: без потолка времени, только счётчик обращений
  lrclibMaxSeconds: 30,       // потолок на весь поиск, с; действует, когда долгий поиск выключен
};

// Допустимые пределы числовых настроек
const LRCLIB_LIMITS = {
  attempts: { min: 1, max: 50 },
  maxSeconds: { min: 10, max: 600 },
};

// Названия языков в двух падежах — для запросов к DeepSeek:
// «переведи на <acc> язык», «если строка уже на <prep>»
const TARGET_LANGUAGES = {
  ru: { name: 'Русский', acc: 'русский', prep: 'русском' },
  en: { name: 'Английский', acc: 'английский', prep: 'английском' },
  uk: { name: 'Украинский', acc: 'украинский', prep: 'украинском' },
  be: { name: 'Белорусский', acc: 'белорусский', prep: 'белорусском' },
  de: { name: 'Немецкий', acc: 'немецкий', prep: 'немецком' },
  fr: { name: 'Французский', acc: 'французский', prep: 'французском' },
  es: { name: 'Испанский', acc: 'испанский', prep: 'испанском' },
  it: { name: 'Итальянский', acc: 'итальянский', prep: 'итальянском' },
  pt: { name: 'Португальский', acc: 'португальский', prep: 'португальском' },
  pl: { name: 'Польский', acc: 'польский', prep: 'польском' },
  tr: { name: 'Турецкий', acc: 'турецкий', prep: 'турецком' },
  zh: { name: 'Китайский', acc: 'китайский', prep: 'китайском' },
  ja: { name: 'Японский', acc: 'японский', prep: 'японском' },
};

const FONT_SIZES = [13, 15, 17, 19, 22];

// Префиксы ключей storage.local, под которыми лежат сохранённые тексты, переводы
// и тайминги, рассчитанные Whisper
const CACHE_PREFIXES = ['ym:', 'lyrics:', 'tr:', 'dsl:', 'wt:', 'ay:'];

async function loadSettings() {
  const { settings } = await browser.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...settings };
}

function saveSettings(settings) {
  return browser.storage.local.set({ settings });
}

// Число из настроек в допустимых пределах; пустое поле или мусор заменяются значением по умолчанию
function clampSetting(value, { min, max }, fallback) {
  if (value === '' || value === null || value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}
