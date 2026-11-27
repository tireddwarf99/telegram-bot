# TikTok, Instagram Reels и YouTube Shorts в Telegram

Бот для Telegram на **Node.js 24+**. Скачивает публичные видео по ссылкам из сообщения или подписи и публикует их отдельными сообщениями в том же чате или теме. Во время обработки Telegram показывает статус отправки файла. Под видео отображается имя отправителя моноширинным шрифтом без ссылки на профиль.

| Платформа | Какие ссылки принимает бот |
| --- | --- |
| TikTok | Полные ссылки на видео, мобильные ссылки, `vt.tiktok.com` и `vm.tiktok.com` |
| Instagram | `instagram.com/reel/…`, `/reels/…` и `/share/reel/…` |
| YouTube | `youtube.com/shorts/…`, включая мобильный домен |

В одном сообщении можно прислать ссылки с разных платформ. Бот удаляет исходное сообщение, когда отправлены все видео. При сбое исходная ссылка остаётся в чате.

## Запуск на Windows

1. Создайте бота через [@BotFather](https://t.me/BotFather).
2. Клонируйте репозиторий и создайте локальный файл настроек в PowerShell.

   ```powershell
   git clone https://github.com/tireddwarf99/telegram-bot.git
   Set-Location telegram-bot
   Copy-Item .env.example .env
   notepad .env
   ```

3. Введите свой токен в `BOT_TOKEN` и сохраните файл. При необходимости задайте `ADMIN_IDS` как список числовых Telegram ID через запятую. Затем запустите бота.

   ```powershell
   npm.cmd start
   ```

4. Добавьте бота в группу как администратора с правом **«Удаление сообщений»**. Оно нужно, чтобы удалять исходные сообщения участников. В личном чате достаточно отправить ссылку.

Для Instagram можно задать `RAPID_API_KEY` с доступом к **Instagram Looter2** на RapidAPI. Бот использует `yt-dlp` как резерв для TikTok и Instagram и пробует его сразу для Instagram без ключа.

Для Shorts установите актуальный официальный `yt-dlp.exe` или пакет `yt-dlp[default]` через pip. Добавьте загрузчик в `PATH` или укажите путь в `YTDLP_PATH`. Бот передаёт `--js-runtimes node`, а FFmpeg из `PATH` используется для объединения раздельных видео и аудио. Для Shorts ключ API не требуется. [Настройка yt-dlp для YouTube](https://github.com/yt-dlp/yt-dlp/wiki/EJS)

## Docker

Заполните `.env` по образцу и выполните `docker compose up -d --build`. Образ включает `yt-dlp` с EJS и FFmpeg. Для логов используйте `docker compose logs -f bot`. SQLite сохраняется в томе `bot-data`. Для локального запуска на одной машине используйте один экземпляр на токен.

## Render Free

1. Опубликуйте исходники из Git. `.gitignore` исключает локальный `.env`, базы SQLite, логи и временные файлы. Для настройки используйте шаблон `.env.example`. В Render создайте **Blueprint** из своего репозитория или **Web Service** с такими же настройками, как в `render.yaml`.
2. Задайте `BOT_TOKEN`, `ADMIN_IDS` и `WEBHOOK_SECRET`. Для Instagram Looter2 добавьте `RAPID_API_KEY` вручную в переменные окружения Render. Команда ниже создаст случайный секрет для webhook.

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. Render подставит `PORT` и `RENDER_EXTERNAL_URL`. Бот сам зарегистрирует `/webhook` через Telegram Bot API. Маршрут `/health` используется для проверки готовности. Локальный polling с этим токеном следует остановить до запуска webhook.

На бесплатном инстансе Render первая ссылка после простоя может ждать холодного запуска. SQLite, кэш `file_id`, локальные логи и настройки банов сбрасываются при засыпании, рестарте инстанса или редеплое. Если данные должны сохраняться, используйте постоянный диск на подходящем тарифе или внешнюю БД. Отправка новых файлов в Telegram учитывается в исходящем трафике. [Ограничения Render Free](https://render.com/docs/free#free-web-services)

## Возможности и настройки

- Для TikTok бот использует цепочку TikWM → Tiklydown → MusicalDown → SnapTik → SSSTik → DLPanda → `yt-dlp`. Для Instagram Reels используются Instagram Looter2 и `yt-dlp`. YouTube Shorts скачиваются через `yt-dlp`. Доступность провайдеров зависит от их ответа и сети хостинга.
- Ролики до 50 МБ загружаются через Telegram Bot API. Если `MAX_UPLOAD_BYTES` ниже 50 МБ, ролики между этим порогом и лимитом отправляются как документы. Для более крупных видео бот пытается подобрать меньшую версию. Для Shorts, которые всё равно превышают лимит, бот сообщает об ограничении и оставляет исходную ссылку в чате.
- SQLite хранит пользователей, баны, историю, счётчики и кэш видео. При повторной отправке бот использует сохранённый `file_id`, чтобы Telegram взял готовый файл со своего сервера. Если Telegram отклоняет сохранённый идентификатор, бот скачивает видео заново.
- `MAX_CONCURRENT_DOWNLOADS=0` означает отсутствие локального ограничения. Для Render задано `1`. `PROVIDER_TIMEOUT` и `CACHE_TTL_SECONDS` задаются в секундах. `CACHE_TTL_SECONDS=0` отключает кэш.
- Всем доступны `/start`, `/help`, `/about` и `/stats`. Администраторы могут использовать `/broadcast <текст>`, `/adminstats`, `/clearcache`, `/logs`, `/ban <user_id>`, `/unban <user_id>` и `/restart`.

`npm.cmd test` запускает локальные проверки на Windows. На Linux и macOS используйте `npm start` и `npm test`. Тесты используют SQLite и имитацию Telegram API и провайдеров.

Цепочка TikTok основана на [cappiavi/tiktok-downloader](https://github.com/cappiavi/tiktok-downloader). Интеграция Instagram Looter2 и формулировки ошибок перенесены из предыдущей версии бота.
