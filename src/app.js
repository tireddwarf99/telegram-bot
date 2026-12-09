import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createBot } from './bot.js';
import { allowedUpdates } from './config.js';
import { Database } from './database.js';
import { createDownloads } from './downloads.js';
import { createTelegram, TelegramError } from './telegram.js';

const maxWebhookBytes = 1_000_000;
const maxPendingJobs = 64;

function readWebhookBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    request.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        request.pause();
        finish(reject, Object.assign(new Error('Webhook payload is too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    request.on('error', (error) => finish(reject, error));
    request.on('aborted', () => finish(reject, new Error('Webhook request aborted')));
  });
}

export async function startWebhook({ port, secret, ready, accept, log }) {
  const expected = Buffer.from(secret);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000 },
    async (request, response) => {
      const reply = (code, text = '', extraHeaders = {}) => {
        if (response.writableEnded) return;
        response.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders }).end(text);
      };
      try {
        const pathname = URL.parse(request.url ?? '', 'http://localhost')?.pathname;
        if (request.method === 'GET' && pathname === '/health') {
          return ready() ? reply(200, 'ok') : reply(503, 'starting or stopping');
        }
        if (request.method !== 'POST' || pathname !== '/webhook') return reply(404);
        const received = Buffer.from(request.headers['x-telegram-bot-api-secret-token'] ?? '');
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) return reply(403);
        if (!ready()) return reply(503);
        if (Number(request.headers['content-length']) > maxWebhookBytes) {
          return reply(413, '', { connection: 'close' });
        }

        let update;
        try {
          update = JSON.parse(await readWebhookBody(request, maxWebhookBytes));
        } catch (error) {
          return error.status === 413 ? reply(413, '', { connection: 'close' }) : reply(400);
        }
        if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return reply(400);
        try {
          if (accept(update) === false) return reply(503);
        } catch (error) {
          log.error(`Could not accept Telegram update: ${error.message}`);
          return reply(503);
        }
        return reply(200);
      } catch (error) {
        log.error(`Webhook request failed: ${error.message}`);
        if (!response.headersSent && !response.writableEnded) reply(500);
        else response.destroy?.();
      }
    });
  server.listen(port, '0.0.0.0');
  await once(server, 'listening');
  return server;
}

export async function poll(telegram, accept, signal, log) {
  await telegram.call('deleteWebhook', { drop_pending_updates: false }, { signal });
  let offset = 0;
  let backoff = 1000;
  while (!signal.aborted) {
    try {
      const updates = await telegram.call('getUpdates', { offset, timeout: 25, allowed_updates: allowedUpdates }, { signal });
      for (const update of updates) {
        if (signal.aborted) return;
        if (accept(update) === false) {
          await delay(250, undefined, { signal });
          break;
        }
        offset = Math.max(offset, update.update_id + 1);
      }
      backoff = 1000;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof TelegramError && [401, 404, 409].includes(error.code)) throw error;
      log.warn(`Polling failed: ${error.message}`);
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

export async function runBot(config, log, quit, seen) {
  const intake = new AbortController();
  const jobsSignal = new AbortController();
  const db = new Database(config.databasePath);
  const telegram = createTelegram(config.token, jobsSignal.signal);
  const downloads = createDownloads({ config, db, log, signal: jobsSignal.signal });
  const jobs = new Set();
  let restarting = false;
  let ready = false;
  let server;
  let sweepTimer;
  const stop = () => intake.abort();
  quit.addEventListener('abort', stop, { once: true });

  try {
    if (quit.aborted) return false;
    const sweep = () => downloads.sweep().catch((error) => log.warn(`Maintenance sweep failed: ${error.message}`));
    await downloads.sweep();
    intake.signal.throwIfAborted();
    const me = await telegram.call('getMe', {}, { signal: intake.signal });
    const bot = createBot({
      telegram, botUser: me, db, downloads, config, log, signal: jobsSignal.signal,
      restart() {
        restarting = true;
        stop();
      },
    });
    const accept = (update) => {
      if (seen.has(update.update_id)) return true;
      if (jobs.size >= maxPendingJobs) return false;
      seen.add(update.update_id);
      if (seen.size > 2048) seen.delete(seen.values().next().value);
      const task = Promise.resolve().then(() => bot.handle(update))
        .catch((error) => {
          if (!jobsSignal.signal.aborted) log.error(`Update ${update.update_id}: ${error.message}`);
        }).finally(() => jobs.delete(task));
      jobs.add(task);
      return true;
    };
    sweepTimer = setInterval(sweep, 900_000);
    sweepTimer.unref();

    if (config.mode === 'webhook') {
      server = await startWebhook({
        port: config.port, secret: config.webhookSecret, ready: () => ready && !intake.signal.aborted, accept, log,
      });
      await telegram.call('setWebhook', {
        url: config.webhookUrl, secret_token: config.webhookSecret,
        allowed_updates: allowedUpdates, drop_pending_updates: false, max_connections: config.webhookMaxConnections,
      }, { signal: intake.signal });
      ready = true;
      log.info(`@${me.username} listening for webhooks on port ${config.port}`);
      if (!intake.signal.aborted) await once(intake.signal, 'abort');
    } else {
      log.info(`@${me.username} starting long polling`);
      await poll(telegram, accept, intake.signal, log);
    }
  } catch (error) {
    if (!intake.signal.aborted) throw error;
  } finally {
    stop();
    quit.removeEventListener('abort', stop);
    clearInterval(sweepTimer);
    const closingServer = server && new Promise((resolve) => server.close(resolve));
    const pending = Promise.allSettled(jobs);
    await Promise.race([pending, delay(15_000, undefined, { ref: false })]);
    jobsSignal.abort();
    server?.closeAllConnections();
    await Promise.all([closingServer, pending]);
    db.close();
  }
  return restarting && !quit.aborted;
}
