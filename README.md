<p align="center">
  <img src="assets/icon-128.png" width="96" height="96" alt="Иконка расширения">
</p>

# Перевод текстов на русский для Yandex Music

Неофициальное расширение для Firefox и Chrome: показывает текст текущей песни в Яндекс Музыке, перевод и тайминги строк в боковой панели.

> Не связано с Яндексом. Не обходит подписку, не скачивает музыку и не снимает защиту.

## Возможности

- Показывает текст текущего трека и подсвечивает строку, которая играет.
- Переводит текст на русский (или другой язык) через DeepSeek.
- Ищет синхронизированный текст в Яндекс Музыке и открытой базе LRCLIB.
- Рассчитывает тайминги по звуку локально с помощью Whisper, если готового текста с таймингами нет.
- Подсвечивает слова в текущей строке.
- Работает с треками, которые плеер отдаёт зашифрованным потоком.
- Хранит настройки, тексты и тайминги локально.

## Откуда берутся данные

| Что | Источник |
|---|---|
| Название, исполнитель, альбом, длительность, обложка | Яндекс Музыка |
| Текст песни | Яндекс Музыка, LRCLIB, DeepSeek |
| Перевод | DeepSeek |
| Тайминги | Whisper, локально в браузере |

## Что нужно

- **Firefox 140+** или **Chrome 116+**.
- Аккаунт Яндекс Музыки. Для полного прослушивания нужна подписка — расширение не даёт к ней доступ.
- **Аккаунт DeepSeek** (бесплатная регистрация) — для перевода. Расширение использует веб-сессию DeepSeek.
- **LRCLIB** — открытая база текстов, регистрация не нужна.
- **Модель Whisper** — бесплатная, скачивается с Hugging Face при первом расчёте таймингов и работает локально.
- Интернет для поиска текста, перевода и первой загрузки модели.

## Установка

### Firefox

Публикация в каталоге addons.mozilla.org планируется. Пока расширение можно загрузить временно:

1. Откройте `about:debugging#/runtime/this-firefox`.
2. Нажмите **«Загрузить временное дополнение»**.
3. Выберите `yandex-lyrics/manifest.json`.
4. Откройте Яндекс Музыку и включите трек. Панель открывается кнопкой на панели инструментов или по `Alt+Shift+L`.

После публикации в AMO установка будет обычной: кнопка «Добавить в Firefox» на странице расширения.

### Chrome

1. Соберите папку: `node build-chrome.js`.
2. Откройте `chrome://extensions`.
3. Включите **«Режим разработчика»**.
4. Нажмите **«Загрузить распакованное расширение»** и выберите папку `yandex-lyrics-chrome`.
5. После пересборки расширения перезагрузите вкладку Яндекс Музыки.

## Использование

- Включите трек в Яндекс Музыке — панель покажет текст и перевод.
- **«Тайминги»** — поставить трек на паузу, собрать звук и рассчитать тайминги строк моделью Whisper.
- **«Заново»** — найти текст и перевод заново, не используя сохранённое.
- **«Настройки»** — язык перевода, модель Whisper, автопрокрутка и другие параметры.

Первый расчёт таймингов может занять время: сначала скачивается модель Whisper, затем идёт распознавание. Дальше модель берётся из локального кэша.

## Приватность

- Расширение не собирает аналитику, не показывает рекламу и не продаёт данные.
- Аудио трека обрабатывается локально и не отправляется на серверы.
- Название трека и текст могут отправляться в LRCLIB и DeepSeek — только для поиска текста и перевода.
- Настройки и кэш хранятся в браузере.

Подробнее: [PRIVACY.md](PRIVACY.md).

## Ограничения

- Это не загрузчик музыки и не обход DRM или подписки.
- Часть треков может быть недоступна по лицензионным причинам.
- Перевод требует аккаунта DeepSeek и интернета; качество зависит от DeepSeek.
- Качество таймингов зависит от модели Whisper: `base` быстрее, `small` и `medium` точнее, но медленнее.
- Некоторые треки с зашифрованным прямым потоком могут не собираться — расширение сообщит причину в диагностике.

## Разработка

- `yandex-lyrics-dev` — рабочая (отладочная) сборка, все правки делаются здесь.
- `yandex-lyrics` — релизная сборка для Firefox.
- `platform/chrome` — файлы Chrome-версии.
- `lib` — сторонние библиотеки: `@huggingface/transformers` 4.3.1 (Apache-2.0), `onnxruntime-web` (MIT).

Проверки и сборка:

```bash
npx web-ext lint --source-dir yandex-lyrics
npx web-ext build --source-dir yandex-lyrics --artifacts-dir dist --overwrite-dest
node build-chrome.js
```

Готовые архивы складываются в `dist`. Chrome-версия собирается в `yandex-lyrics-chrome`.

## Структура

| Путь | Что |
|---|---|
| `yandex-lyrics` | релизная сборка Firefox |
| `yandex-lyrics-dev` | отладочная сборка — все правки здесь |
| `yandex-lyrics-chrome` | собранная Chrome-версия (не в git) |
| `platform/chrome` | MV3-манифест, service worker, мосты Chrome |
| `dist` | собранные архивы `.zip` |
| `sidebar` | боковая панель |
| `whisper` | распознавание и привязка строк к словам |
| `lib` | сторонние библиотеки |
| `assets` | иконки и материалы для публикации |

## Лицензия

Лицензия пока не указана. Для публикации в AMO выберите лицензию (например, MIT) и добавьте файл `LICENSE`.

## Поддержка

- Email: [tobvlad@gmail.com](mailto:tobvlad@gmail.com)
- Issues: GitHub-репозиторий проекта (после публикации).

Расширение создано с помощью агентских сред Claude Code и DeepSeek.

---

# Lyrics Translation into Russian for Yandex Music

An unofficial Firefox and Chrome extension that shows the current song’s lyrics, translation, and line timings in a sidebar panel on Yandex Music.

> Not affiliated with Yandex. It does not bypass subscriptions, download music, or remove DRM.

## Features

- Shows the current track’s lyrics and highlights the line being played.
- Translates lyrics into Russian (or another language) via DeepSeek.
- Searches for synchronized lyrics in Yandex Music and the open LRCLIB database.
- Calculates line timings locally with Whisper when synchronized lyrics are not available.
- Highlights words in the current line.
- Works with tracks that the player serves as an encrypted stream.
- Stores settings, lyrics, and timings locally.

## Data sources

| Data | Source |
|---|---|
| Title, artist, album, duration, artwork | Yandex Music |
| Lyrics | Yandex Music, LRCLIB, DeepSeek |
| Translation | DeepSeek |
| Timings | Whisper, locally in the browser |

## Requirements

- **Firefox 140+** or **Chrome 116+**.
- A Yandex Music account. A subscription is required for full playback; the extension does not provide access to it.
- A **DeepSeek account** (free registration) for translation. The extension uses the DeepSeek web session.
- **LRCLIB** — an open lyrics database, no registration required.
- The **Whisper model** — free, downloaded from Hugging Face on the first timing calculation and runs locally.
- Internet access for lyrics search, translation, and the first model download.

## Installation

### Firefox

Publication on addons.mozilla.org is planned. For now, load the extension temporarily:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **“Load Temporary Add-on”**.
3. Select `yandex-lyrics/manifest.json`.
4. Open Yandex Music and play a track. Open the panel from the toolbar or with `Alt+Shift+L`.

After publication on AMO, installation will be the usual “Add to Firefox” button.

### Chrome

1. Build the folder: `node build-chrome.js`.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **“Load unpacked”** and select `yandex-lyrics-chrome`.
5. Reload the Yandex Music tab after rebuilding the extension.

## Usage

- Play a track on Yandex Music — the panel shows lyrics and translation.
- **“Timings”** pauses the track, collects its audio, and calculates line timings with Whisper.
- **“Refresh”** searches for lyrics and translation again, ignoring the cache.
- **“Settings”** configures the translation language, Whisper model, autoscroll, and other options.

The first timing calculation may take a while: the Whisper model is downloaded first, then recognition runs. After that, the model is cached locally.

## Privacy

- No analytics, ads, or data selling.
- Track audio is processed locally and never uploaded.
- Track title and lyrics may be sent to LRCLIB and DeepSeek only to find lyrics and translation.
- Settings and cache are stored in the browser.

See [PRIVACY.md](PRIVACY.md) for details.

## Limitations

- This is not a music downloader and does not bypass DRM or subscriptions.
- Some tracks may be unavailable for licensing reasons.
- Translation requires a DeepSeek account and internet access; quality depends on DeepSeek.
- Timing quality depends on the Whisper model: `base` is faster, `small` and `medium` are more accurate but slower.
- Some tracks with encrypted direct streams may fail to collect; the extension reports the reason in diagnostics.

## Development

- `yandex-lyrics-dev` — working (debug) build; make all changes here.
- `yandex-lyrics` — Firefox release build.
- `platform/chrome` — Chrome-specific files.
- `lib` — third-party libraries: `@huggingface/transformers` 4.3.1 (Apache-2.0), `onnxruntime-web` (MIT).

Checks and builds:

```bash
npx web-ext lint --source-dir yandex-lyrics
npx web-ext build --source-dir yandex-lyrics --artifacts-dir dist --overwrite-dest
node build-chrome.js
```

Archives are written to `dist`. The Chrome build is created in `yandex-lyrics-chrome`.

## Structure

| Path | Purpose |
|---|---|
| `yandex-lyrics` | Firefox release build |
| `yandex-lyrics-dev` | debug build — all changes go here |
| `yandex-lyrics-chrome` | built Chrome version (not in git) |
| `platform/chrome` | MV3 manifest, service worker, Chrome bridges |
| `dist` | built `.zip` archives |
| `sidebar` | sidebar panel |
| `whisper` | recognition and word-to-line alignment |
| `lib` | third-party libraries |
| `assets` | icons and publishing assets |

## License

No license is specified yet. Before publishing on AMO, choose a license (for example, MIT) and add a `LICENSE` file.

## Support

- Email: [tobvlad@gmail.com](mailto:tobvlad@gmail.com)
- Issues: the project’s GitHub repository (after publication).

The extension was created with the help of the Claude Code and DeepSeek agentic environments.
