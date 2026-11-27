import { loadEnvFile } from 'node:process';

export const telegramUploadLimit = 50_000_000;
export const allowedUpdates = ['message', 'callback_query'];

function integer(env, name, defaultValue, min, max) {
  const value = env[name]?.trim() || String(defaultValue);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function loadConfig(env = process.env) {
  const token = env.BOT_TOKEN?.trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token ?? '')) {
    throw new Error('Set BOT_TOKEN in .env or in the environment using your token from @BotFather.');
  }

  const mode = env.BOT_MODE?.trim() || 'polling';
  if (mode !== 'polling' && mode !== 'webhook') {
    throw new Error('BOT_MODE must be polling or webhook.');
  }

  const webhookSecret = env.WEBHOOK_SECRET?.trim();
  let webhookUrl;
  if (mode === 'webhook') {
    const base = env.WEBHOOK_BASE_URL?.trim() || env.RENDER_EXTERNAL_URL;
    const url = URL.parse(base ?? '');
    if (url?.protocol !== 'https:' || url.username || url.password ||
        !['', '443', '80', '88', '8443'].includes(url.port)) {
      throw new Error('Webhook mode requires WEBHOOK_BASE_URL or RENDER_EXTERNAL_URL with a public HTTPS URL.');
    }
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(webhookSecret ?? '')) {
      throw new Error('Set WEBHOOK_SECRET to 16–256 letters, digits, underscores or hyphens.');
    }
    webhookUrl = new URL('/webhook', url).href;
  }

  const rawAdminIds = (env.ADMIN_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (rawAdminIds.some((id) => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) < 1)) {
    throw new Error('ADMIN_IDS must contain comma-separated numeric Telegram user IDs.');
  }
  const logLevel = env.LOG_LEVEL?.trim().toUpperCase() || 'INFO';
  if (!['DEBUG', 'INFO', 'WARNING', 'ERROR'].includes(logLevel)) {
    throw new Error('LOG_LEVEL must be DEBUG, INFO, WARNING or ERROR.');
  }

  return {
    token,
    mode,
    webhookSecret,
    webhookUrl,
    port: integer(env, 'PORT', 10000, 1, 65535),
    adminIds: new Set(rawAdminIds.map(Number)),
    databasePath: env.DATABASE_PATH || 'data/bot.db',
    tempDir: env.TEMP_DIR || 'data/temp',
    logPath: env.LOG_PATH || 'data/logs/bot.log',
    logLevel,
    providerTimeout: integer(env, 'PROVIDER_TIMEOUT', 25, 1, 300) * 1000,
    maxUploadBytes: integer(env, 'MAX_UPLOAD_BYTES', telegramUploadLimit, 1, telegramUploadLimit),
    cacheTtl: integer(env, 'CACHE_TTL_SECONDS', 86400, 0, 31_536_000),
    maxDownloads: integer(env, 'MAX_CONCURRENT_DOWNLOADS', 0, 0, 1000),
    ytDlpPath: env.YTDLP_PATH || 'yt-dlp',
    rapidApiKey: env.RAPID_API_KEY?.trim(),
  };
}

export function loadLocalEnv() {
  try {
    loadEnvFile('.env');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
