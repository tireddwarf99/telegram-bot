# TikTok, Instagram Reels, and YouTube Shorts for Telegram

A Telegram bot built with **Node.js 24+**. It downloads public videos from links in messages and captions, then posts each video as a separate message in the same chat or topic. Telegram shows a file upload status while the bot works. In group chats, the video caption displays the sender's name in monospace without a profile link.

| Platform | Supported links |
| --- | --- |
| TikTok | Full video links, mobile links, `vt.tiktok.com`, and `vm.tiktok.com` |
| Instagram | `instagram.com/reel/…`, `/reels/…`, and `/share/reel/…` |
| YouTube | `youtube.com/shorts/…`, including the mobile domain |

You can send links from different platforms in one message. The bot deletes the original message after it sends every video. If a download or upload fails, the original message stays in the chat.

## Run on Windows

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Clone the repository and create a local configuration file in PowerShell.

   ```powershell
   git clone https://github.com/tireddwarf99/telegram-bot.git
   Set-Location telegram-bot
   Copy-Item .env.example .env
   notepad .env
   ```

3. Set `BOT_TOKEN` and save the file. To enable admin commands, set `ADMIN_IDS` to a comma-separated list of numeric Telegram user IDs. Then start the bot.

   ```powershell
   npm.cmd ci
   npm.cmd start
   ```

4. For group chats, add the bot as an administrator with the **Delete messages** permission so it can remove members' original messages. In a private chat, send the bot a link.

For Instagram, you can set `RAPID_API_KEY` to a RapidAPI key with access to **Instagram Looter2**. The bot uses `yt-dlp` as a fallback for TikTok and Instagram and uses it directly for Instagram if you omit the key.

Set `YTDLP_PROXY` to an HTTP(S) or SOCKS URL, such as `socks4://proxy.example:1080`, to use it for provider requests and media downloads, including `yt-dlp`. Leave it blank for direct connections. Telegram API traffic uses a direct connection.

For Shorts, install the latest official `yt-dlp.exe` or install `yt-dlp[default]` with pip. Add the executable to `PATH` or set `YTDLP_PATH` to its location. The bot passes `--js-runtimes node` and uses FFmpeg from `PATH` to merge separate video and audio tracks. Shorts do not require an API key. [Set up yt-dlp for YouTube](https://github.com/yt-dlp/yt-dlp/wiki/EJS)

## Docker

Fill in `.env` using the template and run `docker compose up -d --build`. The image includes `yt-dlp` with EJS and FFmpeg. Use `docker compose logs -f bot` to follow the logs. SQLite data is stored in the `bot-data` volume. Run one bot instance per token.

## Webhook mode

1. Set `BOT_MODE=webhook`, `WEBHOOK_BASE_URL` to your public HTTPS URL, and `PORT` to your service's listening port.
2. Set `BOT_TOKEN` and `WEBHOOK_SECRET`. Generate a random webhook secret with this command.

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. Stop any polling instance that uses the same token, then start the webhook instance. The bot registers `/webhook` through the Telegram Bot API. Use `/health` to check readiness.

Keep `.env`, SQLite databases, logs, and temporary files local. Git ignores these files. Use persistent storage for SQLite if your deployment replaces its local filesystem on restart.

## Features and settings

- For TikTok, the bot tries TikWM → Tiklydown → MusicalDown → SnapTik → SSSTik → DLPanda → `yt-dlp`. It uses Instagram Looter2 and `yt-dlp` for Instagram Reels, and `yt-dlp` for YouTube Shorts. Provider availability depends on their responses and the network where the bot runs.
- The bot uploads videos up to 50 MB through the Telegram Bot API. If `MAX_UPLOAD_BYTES` is below 50 MB, it sends videos between that threshold and the API limit as documents. For larger videos, the bot tries to find a smaller version. If a Short still exceeds the limit, the bot reports the size error and leaves the original link in the chat.
- SQLite stores users, bans, download history, counters, and cached video information. On repeat requests, the bot uses the saved `file_id` to resend a file already stored by Telegram. If Telegram rejects that identifier, the bot downloads the video again.
- `MAX_CONCURRENT_DOWNLOADS=0` disables the local concurrency limit. `PROVIDER_TIMEOUT` and `CACHE_TTL_SECONDS` are measured in seconds. Set `CACHE_TTL_SECONDS=0` to disable the cache.
- Everyone can use `/start`, `/help`, `/about`, and `/stats`. Administrators can also use `/broadcast <text>`, `/adminstats`, `/clearcache`, `/logs`, `/ban <user_id>`, `/unban <user_id>`, and `/restart`.

Run `npm.cmd test` on Windows. On Linux and macOS, install dependencies with `npm ci`, then use `npm start` or `npm test`. The tests use SQLite and mock the Telegram API and download providers.

The TikTok provider chain is based on [cappiavi/tiktok-downloader](https://github.com/cappiavi/tiktok-downloader). The Instagram Looter2 integration and error messages come from the previous version of this bot.

### Traffic and retention

A message may contain five distinct media links. Non-admin senders have a quota of ten links per one-minute window. If a message exceeds either limit, it stays in the chat and the bot explains the limit. At 64 active updates, the webhook asks Telegram to retry and polling waits for capacity. Photo posts are limited to 35 images.

Set `BOT_PROFILE=neutral` for a neutral English interface, or keep `original` for the existing voice. `WEBHOOK_MAX_CONNECTIONS` accepts 1–100 (default 1 with a single download slot, otherwise 40). Expired cache entries and download history older than `DOWNLOAD_HISTORY_DAYS` (default 90) are removed at startup and every 15 minutes. Lifetime counters are retained.
