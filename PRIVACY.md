# Политика конфиденциальности

**Расширение:** «Перевод текстов на русский для Yandex Music»  
**Дата вступления в силу:** 5 декабря 2026 г.  
**Контакт:** tobvlad@gmail.com

Это неофициальное расширение. Оно не связано с Яндексом и не одобрено им.

## Коротко

- Расширение не собирает аналитику, не показывает рекламу и не продаёт данные.
- Аудио трека обрабатывается локально в браузере и не отправляется на серверы.
- Название трека, исполнитель и текст могут отправляться в LRCLIB и DeepSeek — только чтобы найти текст и перевод.
- Настройки и кэш хранятся локально в браузере.

## Какие данные обрабатываются

Расширение работает на странице Яндекс Музыки и в своей боковой панели.

1. **Данные текущего трека:** название, исполнитель, альбом, длительность, обложка. Берутся из плеера Яндекс Музыки.
2. **Текст песни:** из Яндекс Музыки, LRCLIB или DeepSeek.
3. **Перевод:** текст песни отправляется в DeepSeek.
4. **Тайминги:** звук трека временно декодируется в браузере и распознаётся моделью Whisper локально. Аудио не покидает устройство.
5. **Настройки:** язык перевода, модель Whisper, автоскролл и другие параметры.

## Кому передаются данные

- **LRCLIB** (`https://lrclib.net`) — название, исполнитель, альбом и длительность для поиска синхронизированного текста.
- **DeepSeek** (`https://chat.deepseek.com`) — текст песни и запрос на перевод или поиск текста.
- **Hugging Face** (`https://huggingface.co`) — загрузка файлов модели Whisper. Пользовательские данные при этом не передаются, только запрос за моделью.
- **Яндекс Музыка** (`https://music.yandex.ru`, `https://api.music.yandex.*`) — расширение использует существующую сессию пользователя для получения данных трека и текста. Расширение не отправляет эти данные Яндексу сверх обычной работы плеера.

Данные не передаются рекламным сетям и аналитическим сервисам и не продаются.

## Что не передаётся

- Аудио трека.
- Логин, пароль и cookies аккаунта Яндекс — они остаются в браузере и используются только для запросов к Яндекс Музыке.
- История прослушивания.
- Данные других вкладок и сайтов.

## Хранение

- Настройки, найденные тексты, переводы и тайминги хранятся в `storage.local` браузера.
- Модель Whisper кэшируется локально (Cache Storage/IndexedDB) после первой загрузки.
- Аудио и промежуточные PCM-данные существуют только в памяти на время расчёта таймингов.

## Удаление данных

Удалите расширение — браузер удалит его локальные данные (`storage.local` и кэш). Отдельных аккаунтов и серверного хранения у расширения нет.

## Дети

Расширение не предназначено для детей младше 13 лет и не собирает данные о них.

## Изменения

Политика может обновляться вместе с расширением. Актуальная версия публикуется по этому адресу.

## Контакт

По вопросам конфиденциальности: tobvlad@gmail.com.

---

# Privacy Policy (English)

**Extension:** “Translation of Lyrics into Russian for Yandex Music”  
**Effective date:** December 5, 2026  
**Contact:** tobvlad@gmail.com

This is an unofficial extension and is not affiliated with or endorsed by Yandex.

- The extension does not collect analytics, show ads, or sell data.
- Track audio is processed locally in the browser and is never uploaded.
- Track title, artist, and lyrics may be sent to LRCLIB and DeepSeek only to find lyrics and translations.
- Settings and cache are stored locally in the browser.

Data recipients: LRCLIB (`https://lrclib.net`) for lyrics search; DeepSeek (`https://chat.deepseek.com`) for translation and lyrics lookup; Hugging Face (`https://huggingface.co`) to download the Whisper model; Yandex Music (`https://music.yandex.ru`, `https://api.music.yandex.*`) with the user’s existing session to read track data and lyrics.

Audio is never sent to any server. Account credentials and cookies stay in the browser. Removing the extension deletes its local data. Contact: tobvlad@gmail.com.
