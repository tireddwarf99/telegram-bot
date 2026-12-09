import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

export const telegramUploadLimit = 50_000_000;
export const allowedUpdates = ['message', 'callback_query'];
const installedYtDlp = fileURLToPath(new URL('../.runtime/yt-dlp', import.meta.url));
const renderCookiesPath = '/etc/secrets/cookies.txt';

function integer(env, name, defaultValue, min, max) {
  const value = env[name]?.trim() || String(defaultValue);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function loadConfig(env = process.env) {
  const token = env.BOT_TOKEN?.trim() || env.TELEGRAM_API?.trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token ?? '')) {
    throw new Error('Set BOT_TOKEN or TELEGRAM_API to your token from @BotFather.');
  }

  const hostedUrl = env.RENDER_EXTERNAL_URL?.trim();
  const mode = env.BOT_MODE?.trim() || (hostedUrl ? 'webhook' : 'polling');
  if (mode !== 'polling' && mode !== 'webhook') {
    throw new Error('BOT_MODE must be polling or webhook.');
  }

  let webhookSecret = env.WEBHOOK_SECRET?.trim() || env.TELEGRAM_WEBHOOK_SECRET?.trim();
  let webhookUrl;
  if (mode === 'webhook') {
    const base = env.WEBHOOK_BASE_URL?.trim() || hostedUrl;
    const url = URL.parse(base ?? '');
    if (url?.protocol !== 'https:' || url.username || url.password ||
        !['', '443', '80', '88', '8443'].includes(url.port)) {
      throw new Error('Webhook mode requires WEBHOOK_BASE_URL or RENDER_EXTERNAL_URL with a public HTTPS URL.');
    }
    if (!webhookSecret && hostedUrl) {
      webhookSecret = createHmac('sha256', token).update('render-telegram-webhook').digest('hex');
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

  const configuredYtDlp = env.YTDLP_PATH?.trim();
  const ytDlpPath = (!configuredYtDlp || configuredYtDlp === 'yt-dlp') && hostedUrl && existsSync(installedYtDlp)
    ? installedYtDlp
    : configuredYtDlp || 'yt-dlp';

  const maxDownloads = integer(env, 'MAX_CONCURRENT_DOWNLOADS', hostedUrl ? 1 : 0, 0, 1000);
  const profile = env.BOT_PROFILE?.trim() || 'original';
  if (!['original', 'neutral'].includes(profile)) throw new Error('BOT_PROFILE must be original or neutral.');

  const ytDlpCookiesB64 = env.YTDLP_COOKIES_B64?.replace(/\s+/g, '') || undefined;
  let ytDlpCookies;
  if (ytDlpCookiesB64) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(ytDlpCookiesB64) || ytDlpCookiesB64.length % 4 !== 0) {
      throw new Error('YTDLP_COOKIES_B64 must be valid base64-encoded cookies.txt content.');
    }
    ytDlpCookies = Buffer.from(ytDlpCookiesB64, 'base64').toString('utf8');
  }
  const configuredCookiesPath = env.YTDLP_COOKIES_PATH?.trim();
  const ytDlpCookiesPath = ytDlpCookies
    ? undefined
    : configuredCookiesPath || (hostedUrl && existsSync(renderCookiesPath) ? renderCookiesPath : undefined);

  return {
    profile,
    webhookMaxConnections: integer(env, 'WEBHOOK_MAX_CONNECTIONS', maxDownloads === 1 ? 1 : 40, 1, 100),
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
    maxDownloads,
    ytDlpPath,
    ytDlpCookies,
    ytDlpCookiesB64,
    ytDlpCookiesPath,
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
