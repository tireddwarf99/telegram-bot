import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { poll, startWebhook } from '../src/app.js';
import { createBot } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/database.js';
import { createDownloads, findLinks } from '../src/downloads.js';
import { createMediaRequest } from '../src/http.js';
import { instagramLooter } from '../src/instagram.js';
import { DownloadError, mediaErrorText, mediaMessages, remoteError } from '../src/media-errors.js';
import { createInstagramProviders, createProviders, createYouTubeProviders, fxTikTokMedia } from '../src/providers.js';
import { createTelegram } from '../src/telegram.js';

const log = { debug() {}, info() {}, warn() {}, error() {}, tail: () => 'provider <response>' };
const post = 'https://www.tiktok.com/@example/video/123';
const reel = 'https://www.instagram.com/reel/Test_456/';
const short = 'https://www.youtube.com/shorts/xAbCdEf_123';
const missingShort = 'https://www.youtube.com/shorts/ErrOrShort_';
const media = 'https://video.example.com/video.mp4';

function deferred() {
  return Promise.withResolvers();
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tiktok-bot-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const config = {
    tempDir: join(dir, 'temp'), maxDownloads: 1, cacheTtl: 3600, providerTimeout: 2000,
    adminIds: new Set([77]), maxUploadBytes: 50_000_000,
  };
  await mkdir(config.tempDir);
  return { dir, config };
}

test('media HTTPS requests tunnel through HTTP CONNECT and SOCKS4', async (t) => {
  const target = 'https://example.com/file.mp4';
  const signal = AbortSignal.timeout(5000);
  const resolvePublic = async (hostname) => {
    assert.equal(hostname, 'example.com');
    return [{ address: '93.184.216.34', family: 4 }];
  };

  const openProxy = async (onData) => {
    const data = deferred();
    const server = createServer((socket) => socket.once('data', (chunk) => {
      data.resolve(chunk);
      onData(socket);
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { port: server.address().port, data: data.promise };
  };

  const http = await openProxy((socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
  const viaHttp = createMediaRequest('http://127.0.0.1:' + http.port, { resolvePublic });
  const { response } = await viaHttp(target, { signal });
  assert.equal(response.statusCode, 502);
  response.resume();
  assert.match((await http.data).toString(), /^CONNECT 93\.184\.216\.34:443 HTTP\/1\.1\r\n/);

  const socks = await openProxy((socket) => socket.end(Buffer.from([0, 91, 0, 0, 0, 0, 0, 0])));
  const viaSocks = createMediaRequest('socks4://127.0.0.1:' + socks.port, { resolvePublic });
  await assert.rejects(viaSocks(target, { signal }), /rejected/i);
  assert.deepEqual((await socks.data).subarray(0, 8), Buffer.from([4, 1, 1, 187, 93, 184, 216, 34]));
});

test('the download transport is shared by the provider request and the media file', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const calls = [];
  const request = async (value) => {
    const url = new URL(value);
    calls.push(url);
    const fromTikwm = url.hostname === 'www.tikwm.com';
    const response = Readable.from([Buffer.from(fromTikwm
      ? JSON.stringify({ code: 0, data: { play: media } }) : 'video file')]);
    response.statusCode = 200;
    response.headers = { 'content-type': fromTikwm ? 'application/json' : 'video/mp4' };
    return { response, url };
  };
  const downloads = createDownloads({ config, db, log, signal, request });
  await downloads.withVideo(post, async ({ path, provider }) => {
    assert.equal(provider, 'tikwm');
    assert.equal(await readFile(path, 'utf8'), 'video file');
  });
  assert.deepEqual(calls.map((url) => url.hostname), ['www.tikwm.com', new URL(media).hostname]);
  assert.equal(calls[0].searchParams.get('url'), post);
});

test('yt-dlp receives the configured proxy and retries an incomplete TikTok response once', async (t) => {
  const { config } = await fixture(t);
  const destination = join(config.tempDir, 'video.mp4');
  const proxy = 'socks5://proxy.example:1080';
  let attempts = 0;
  const [, provider] = createProviders({ ...config, ytDlpPath: 'yt-dlp', ytDlpProxy: proxy },
    async (executable, args) => {
      assert.equal(executable, 'yt-dlp');
      assert.equal(args[args.indexOf('--proxy') + 1], proxy);
      assert.equal(args.at(-1), post);
      if (++attempts === 1) {
        await writeFile(destination, 'incomplete');
        throw Object.assign(new Error('download failed'), { stderr: 'ERROR: Unable to download webpage: 8 bytes missing' });
      }
      assert.deepEqual(await readdir(config.tempDir), []);
      return { stdout: JSON.stringify({ id: '123', url: media, filepath: destination }) };
    }).at(-1);
  const [candidate] = provider(post);
  const video = await candidate.download(destination, new AbortController().signal);
  assert.equal(video.url, media);
  assert.equal(attempts, 2);
});

test('the Shorts link retries once when the proxy closes the connection', async (t) => {
  const { config } = await fixture(t);
  const url = 'https://www.youtube.com/shorts/vIptcQcj3BA';
  const proxy = 'socks4://proxy.example:1080';
  const attempts = [];
  const [[, provider]] = createYouTubeProviders({ ...config, ytDlpPath: 'yt-dlp', ytDlpProxy: proxy },
    async (executable, args) => {
      assert.equal(args.at(-1), url);
      assert.equal(args[args.indexOf('--proxy') + 1], proxy);
      assert.equal(args[args.indexOf('--remux-video') + 1], 'mp4');
      assert.match(args[args.indexOf('--output') + 1], /video\.%\(ext\)s$/);
      attempts.push(args[args.indexOf('--output') + 1]);
      throw Object.assign(new Error('download failed'), {
        stderr: 'ERROR: Unable to download API page: [WinError 10054] An existing connection was forcibly closed by the remote host',
      });
    });
  const [candidate] = provider(findLinks({ text: url })[0]);
  await assert.rejects(candidate.download(join(config.tempDir, 'video.mp4'), new AbortController().signal),
    { reason: 'temporary' });
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  assert.deepEqual(await readdir(config.tempDir), []);
});

test('Instagram yt-dlp retries timed out requests over IPv4 without a proxy and avoids duplicate error prefixes', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const calls = [];
  const streamed = [];
  const downloads = createDownloads({
    config, db, log, signal: new AbortController().signal,
    stream: async (video) => {
      streamed.push(video);
      throw new Error('kkinstagram unavailable');
    },
    instagramProviders: createInstagramProviders({ ...config, ytDlpPath: 'yt-dlp' },
      async (_executable, args) => {
        calls.push(args);
        const destination = args[args.indexOf('--output') + 1];
        if (calls.length === 1) {
          throw Object.assign(new Error('download failed'), {
            stderr: "ERROR: [Instagram] DgVHOkco2o3: Unable to download webpage: timed out (caused by TransportError('timed out'))",
          });
        }
        if (args.at(-1).includes('DbQfFvRNx_z')) {
          throw Object.assign(new Error('download failed'), {
            stderr: "ERROR: [Instagram] DbQfFvRNx_z: Unable to download webpage: [Errno 104] Connection reset by peer (caused by TransportError('[Errno 104] Connection reset by peer'))",
          });
        }
        await writeFile(destination, 'mock reel');
        return { stdout: JSON.stringify({ id: 'DgVHOkco2o3', url: media, filepath: destination }) };
      }),
  });

  await downloads.withVideo('https://www.instagram.com/reel/DgVHOkco2o3/', async (video) => {
    assert.equal(video.provider, 'yt-dlp');
    assert.equal(await readFile(video.path, 'utf8'), 'mock reel');
  });
  assert.equal(streamed.length, 1);
  assert.equal(streamed[0].url, 'https://kkinstagram.com/reel/DgVHOkco2o3/');
  assert.equal(streamed[0].headers['user-agent'], 'TelegramBot (like TwitterBot)');
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].includes('--force-ipv4'));
  assert.ok(calls[1].includes('--force-ipv4'));
  assert.equal(calls[0][calls[0].indexOf('--socket-timeout') + 1], '15');

  await assert.rejects(
    downloads.withVideo('https://www.instagram.com/reel/DbQfFvRNx_z/', async () => {}),
    (error) => error.reason === 'temporary' &&
      error.message.includes('yt-dlp: [Instagram] DbQfFvRNx_z:') &&
      !error.message.includes('yt-dlp: yt-dlp:'),
  );
  assert.equal(calls.length, 4);
  assert.ok(!calls[2].includes('--force-ipv4'));
  assert.ok(calls[3].includes('--force-ipv4'));
});

test('node index.js starts from the repository root and reaches configuration validation', async (t) => {
  const { dir } = await fixture(t);
  const entry = fileURLToPath(new URL('../index.js', import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    cwd: dir, env: { ...process.env, BOT_TOKEN: '', TELEGRAM_API: '' }, encoding: 'utf8',
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set BOT_TOKEN or TELEGRAM_API/);
});

test('existing hosted settings activate the webhook and accept the legacy Telegram token', () => {
  const token = '123456:' + 'x'.repeat(30);
  const env = { TELEGRAM_API: token, RENDER_EXTERNAL_URL: 'https://bot.example.com', PORT: '10100' };
  const config = loadConfig(env);
  assert.equal(config.token, token);
  assert.equal(config.mode, 'webhook');
  assert.equal(config.webhookUrl, 'https://bot.example.com/webhook');
  assert.match(config.webhookSecret, /^[a-f0-9]{64}$/);
  assert.equal(config.port, 10100);
  assert.equal(config.maxDownloads, 1);
  assert.equal(loadConfig({ ...env, TELEGRAM_WEBHOOK_SECRET: 'existing-secret-123' }).webhookSecret, 'existing-secret-123');
  assert.equal(loadConfig({ ...env, BOT_MODE: 'polling' }).mode, 'polling');
  assert.equal(loadConfig({ BOT_TOKEN: token }).mode, 'polling');
});

test('a batch falls back across providers and shares a file until every delivery is done', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const calls = [];
  const firstStarted = deferred();
  const finishFirst = deferred();
  const finishSecond = deferred();
  const secondStarted = deferred();
  const downloads = createDownloads({
    config, db, log, signal: new AbortController().signal,
    providers: [
      ['first', async () => [{ url: 'https://video.example.com/expired' }]],
      ['second', async () => [{ url: media, hd: true }]],
    ],
    stream: async (video, path) => {
      calls.push(video.url);
      if (video.url !== media) throw new Error('expired');
      await writeFile(path, 'example video');
      return 13;
    },
  });

  const first = downloads.withVideo(post + '?sender=first', async (video) => {
    assert.equal(video.provider, 'second');
    firstStarted.resolve(video.path);
    await finishFirst.promise;
  });
  const second = downloads.withVideo(post, async (video) => {
    secondStarted.resolve(video.path);
    await finishSecond.promise;
    assert.equal(await readFile(video.path, 'utf8'), 'example video');
  });
  const [firstPath, secondPath] = await Promise.all([firstStarted.promise, secondStarted.promise]);
  assert.equal(firstPath, secondPath);
  finishFirst.resolve();
  await first;
  finishSecond.resolve();
  await second;
  assert.deepEqual(calls, ['https://video.example.com/expired', media]);
  assert.deepEqual(await readdir(config.tempDir), []);

  db.saveFile('123', 'recent-file-id', 'video');
  await downloads.withVideo(post, async (video) => assert.equal(video.fileId, 'recent-file-id'));
  assert.equal(calls.length, 2);
});

test('the SQLite migration retains cached videos from the Python schema', async (t) => {
  const { dir } = await fixture(t);
  const path = join(dir, 'legacy.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE cache (
      video_id TEXT PRIMARY KEY, source_url TEXT, video_url TEXT,
      title TEXT, author TEXT, duration INTEGER, music_url TEXT, thumbnail TEXT, provider TEXT,
      file_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO cache (video_id, source_url, video_url, file_id) VALUES ('123', 'tiktok', 'video', 'legacy');
  `);
  old.close();
  const db = new Database(path);
  try {
    const cached = db.getCache('123', 3600);
    assert.equal(cached.fileId, 'legacy');
    assert.equal(cached.fileKind, 'video');
    assert.equal(cached.hd, false);
  } finally {
    db.close();
  }
});

test('an oversized candidate is cleaned up and only returned when no uploadable version exists', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const oversized = {
    url: 'https://video.example.com/oversized.mp4',
    download: async (path) => {
      await writeFile(path, 'partial file');
      return { url: 'https://video.example.com/oversized.mp4', oversized: true, hd: true };
    },
  };
  const providers = [['large', async () => [oversized]]];
  const setup = {
    config, db, log, signal: new AbortController().signal, providers,
    stream: async (video, path) => {
      await writeFile(path, 'standard');
      return 8;
    },
  };
  await createDownloads(setup).withVideo(post, async (video) => {
    assert.equal(video.oversized, true);
    assert.deepEqual(await readdir(config.tempDir), []);
  });
  providers.push(['small', async () => [{ url: media }]]);
  await createDownloads(setup).withVideo(post, async (video) => {
    assert.equal(video.provider, 'small');
    assert.equal(await readFile(video.path, 'utf8'), 'standard');
  });
  assert.deepEqual(await readdir(config.tempDir), []);
});

test('group videos are standalone with the sender caption and only replace successful link messages', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const signal = new AbortController().signal;
  let restartCount = 0;
  const calls = [];
  const telegram = createTelegram('fake-token', signal, { fetcher: async (url, options) => {
    const request = new Request(url, options);
    const method = new URL(url).pathname.split('/').at(-1);
    const multipart = request.headers.get('content-type').startsWith('multipart/');
    const params = multipart ? Object.fromEntries(await request.formData()) : await request.json();
    if (multipart) {
      assert.equal(await (params.video ?? params.document).text(), 'mock video');
    }
    calls.push({ method, params });
    if (params.video === 'expired') {
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: wrong file identifier' }, { status: 400 });
    }
    const message = { chat: { id: Number(params.chat_id) || 1 }, message_id: 300 + calls.length };
    if (method === 'sendVideo') message.video = { file_id: 'fresh-file-id' };
    if (method === 'sendDocument') message.document = { file_id: 'fresh-document-id' };
    return Response.json({ ok: true, result: message });
  } });
  const downloads = createDownloads({
    config, db, log, signal,
    providers: [['test', async (url) => {
      if (url.endsWith('/777')) throw new DownloadError('Unavailable video', 'empty');
      return [{ url: media, title: '<dogs> & cats', hd: true }];
    }]],
    instagramProviders: [['instagram-looter2', async (canonical) => {
      assert.equal(canonical, reel);
      return [{ url: media }];
    }]],
    youtubeProviders: [['yt-dlp', async (canonical) => {
      if (canonical === missingShort) throw new DownloadError('Requested format is not available', 'unsupported');
      assert.equal(canonical, short);
      return [{ download: async (path) => {
        await writeFile(path, 'mock video');
        return { url: canonical };
      } }];
    }]],
    stream: async (video, path) => {
      await writeFile(path, 'mock video');
      return 10;
    },
  });
  const bot = createBot({
    telegram, botUser: { id: 99, username: 'TestDownloaderBot' }, db, downloads, config, log, signal,
    restart: () => restartCount++,
  });
  const secret = 'some-test-webhook-secret';
  const pending = [];
  let ready = false;
  const webhook = await startWebhook({
    port: 0, secret, ready: () => ready, accept: (update) => pending.push(bot.handle(update)), log,
  });
  t.after(() => new Promise((resolve) => webhook.close(resolve)));
  const requestWebhook = (method, url, body, token) => new Promise((resolve) => {
    const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url, headers: { 'x-telegram-bot-api-secret-token': token },
    });
    webhook.emit('request', request, { writeHead: (status) => ({ end: () => resolve(status) }) });
  });
  assert.equal(await requestWebhook('GET', '/health'), 503);
  ready = true;
  assert.equal(await requestWebhook('GET', '/health'), 200);
  const submit = (body, token) => requestWebhook('POST', '/webhook', body, token);
  const sender = 'Ира 😀 <& Петрова';
  const codeEntities = [{ type: 'code', offset: 0, length: sender.length }];
  const message = (text, id = 88, messageId = 101) => ({
    text, message_id: messageId, chat: { id: -100111, type: 'supergroup' },
    from: { id, first_name: 'Ира 😀 <&', last_name: 'Петрова', username: 'account' },
    is_topic_message: true, message_thread_id: 17,
  });
  assert.equal(await submit({ update_id: 1, message: message(post) }, 'incorrect'), 403);
  await submit({ update_id: 1, message: message(post) }, secret);
  await pending.shift();
  await submit({ update_id: 2, message: message(post, 88, 102) }, secret);
  await pending.shift();
  db.saveFile('123', 'expired', 'video');
  await submit({ update_id: 3, message: message(post, 88, 103) }, secret);
  await pending.shift();
  const sent = calls.filter(({ method }) => method === 'sendVideo').map(({ params }) => params);
  assert.equal(calls.filter(({ method }) => method === 'sendMessage' || method === 'editMessageText').length, 0);
  const actions = calls.filter(({ method }) => method === 'sendChatAction');
  assert.equal(actions.length, 3);
  assert.deepEqual(actions[0].params, { chat_id: -100111, message_thread_id: 17, action: 'upload_document' });
  assert.equal(sent[0].message_thread_id, '17');
  assert.equal(sent[0].caption, sender);
  assert.deepEqual(JSON.parse(sent[0].caption_entities), codeEntities);
  assert.deepEqual(sent[1].caption_entities, codeEntities);
  assert.ok(sent.every((params) => !('reply_parameters' in params) && !('reply_markup' in params)));
  assert.equal(sent[1].video, 'fresh-file-id');
  assert.equal(sent[2].video, 'expired');
  assert.equal(typeof sent[3].video.text, 'function');
  for (const [messageId, upload] of [[101, sent[0]], [102, sent[1]], [103, sent[3]]]) {
    const deleted = calls.filter(({ method, params }) => method === 'deleteMessage' && params.message_id === messageId);
    assert.equal(deleted.length, 1);
    assert.ok(calls.indexOf(deleted[0]) > calls.findIndex(({ params }) => params === upload));
  }

  config.maxUploadBytes = 5;
  const batchStart = calls.length;
  await bot.handle({ message: message(`${post} ${reel}?igsh=test ${short}?si=test`, 88, 104) });
  const batch = calls.slice(batchStart);
  const documents = batch.filter(({ method }) => method === 'sendDocument').map(({ params }) => params);
  assert.deepEqual(documents.map(({ document }) => document.name).sort(), ['instagram.mp4', 'youtube.mp4']);
  for (const document of documents) {
    assert.equal(document.caption, sender);
    assert.deepEqual(JSON.parse(document.caption_entities), codeEntities);
    assert.ok(!('reply_parameters' in document) && !('reply_markup' in document));
  }
  assert.equal(batch.filter(({ method }) => method === 'sendChatAction').length, 1);
  assert.equal(db.getCache('instagram:Test_456', 3600).fileId, 'fresh-document-id');
  assert.equal(db.getCache('youtube:xAbCdEf_123', 3600).fileId, 'fresh-document-id');
  const sourceDeletes = batch.filter(({ method, params }) => method === 'deleteMessage' && params.message_id === 104);
  assert.equal(sourceDeletes.length, 1);
  assert.ok(batch.indexOf(sourceDeletes[0]) > batch.findLastIndex(({ method }) => method === 'sendDocument'));
  assert.ok(batch.indexOf(sourceDeletes[0]) > batch.findIndex(({ method }) => method === 'sendVideo'));

  const partialStart = calls.length;
  await bot.handle({ message: message(`${post} ${post.replace('/123', '/777')}`, 88, 105) });
  assert.ok(calls.slice(partialStart).some(({ method }) => method === 'sendVideo'));
  assert.ok(calls.slice(partialStart).some(({ method, params }) =>
    method === 'sendMessage' && params.text === 'НОУ ВИДЕОС ДЛЯ ТЕБЯ'));
  assert.ok(!calls.slice(partialStart).some(({ method, params }) => method === 'deleteMessage' && params.message_id === 105));

  const cachedStart = calls.length;
  const mobileShort = short.replace('www.youtube', 'm.youtube') + '/?si=other';
  await bot.handle({ message: message(mobileShort, 88, 106) });
  assert.ok(calls.slice(cachedStart).some(({ method, params }) =>
    method === 'sendDocument' && params.document === 'fresh-document-id'));

  const shortFailureStart = calls.length;
  await bot.handle({ message: message(missingShort, 88, 107) });
  const shortFailure = calls.slice(shortFailureStart);
  assert.ok(shortFailure.some(({ method, params }) =>
    method === 'sendMessage' && params.text === 'НОУ ВИДЕОС ДЛЯ ТЕБЯ'));
  assert.ok(!shortFailure.some(({ method }) => method === 'deleteMessage'));

  const privateStart = calls.length;
  await bot.handle({ message: {
    ...message(`${post} ${reel}`, 89, 108), chat: { id: 89, type: 'private' }, is_topic_message: false,
  } });
  const privateUploads = calls.slice(privateStart).filter(({ method }) => ['sendVideo', 'sendDocument'].includes(method));
  assert.deepEqual(privateUploads.map(({ method }) => method).sort(), ['sendDocument', 'sendVideo']);
  for (const { params } of privateUploads) {
    assert.ok(!('caption' in params) && !('caption_entities' in params));
  }

  await bot.handle({ message: message('/ban 88', 77) });
  const count = calls.length;
  await bot.handle({ message: message(post) });
  assert.equal(calls.length, count);
  await bot.handle({ message: message('/unban 88', 77) });
  await bot.handle({ message: message('/restart@TestDownloaderBot', 77) });
  assert.equal(restartCount, 1);
  assert.equal(db.stats().total_downloads, 10);
  assert.equal(db.stats().total_failed, 2);
  assert.deepEqual(await readdir(config.tempDir), []);
});

test('Instagram Looter2 sends the key only to its API host and classifies the returned media', async () => {
  const signal = new AbortController().signal;
  const responseFor = (payload, statusCode = 200) => {
    return async (url, options) => {
      assert.equal(url.origin, 'https://instagram-looter2.p.rapidapi.com');
      assert.equal(url.pathname, '/post-dl');
      assert.equal(url.searchParams.get('link'), reel);
      assert.deepEqual([...options.allowedHosts], ['instagram-looter2.p.rapidapi.com']);
      assert.equal(options.headers['x-rapidapi-key'], 'test-api-key');
      const response = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { statusCode });
      return { response };
    };
  };
  const fetchReel = (data, status) => instagramLooter(reel, 'test-api-key', signal, responseFor({ data }, status));
  const image = { type: 'image', link: 'https://video.example.com/image.jpg' };
  assert.deepEqual(await fetchReel({ medias: [image, { type: 'video', link: media }] }),
    [{ url: media, headers: { referer: 'https://www.instagram.com/' } }]);
  await assert.rejects(fetchReel({ medias: [] }), (error) => mediaErrorText(error, 'instagram') === mediaMessages.instagramEmpty);
  await assert.rejects(fetchReel({ medias: [image] }), (error) => mediaErrorText(error, 'instagram') === mediaMessages.instagramUnsupported);
  await assert.rejects(fetchReel(null, 403), (error) => error.status === 403 &&
    mediaErrorText(error, 'instagram') === mediaMessages.instagramFailure);
  assert.equal(mediaErrorText(remoteError(503), 'tiktok'), mediaMessages.tiktokTemporary);
  assert.equal(mediaErrorText(remoteError(503), 'youtube'), 'ютуб лёг нахуй, кинь ссылку через пару минут');
  assert.equal(mediaErrorText(new Error('download failed'), 'youtube'), 'поломал теперь чини сам хуесос');
  assert.equal(mediaErrorText({ code: 413 }, 'youtube'), mediaMessages.tooLarge);
});

test('fxTikTok downloads a normal video when TikWM refuses the request', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const calls = [];
  const request = async (value) => {
    const url = new URL(value);
    calls.push(url.hostname);
    const tiktok = url.hostname === 'www.tikwm.com';
    const fx = url.hostname === 'tnktok.com';
    const body = fx
      ? '<meta property="og:image" content="https://example.com/thumbnail.jpg">' +
        '<meta content="' + media + '" name="og:video">'
      : 'video file';
    const response = Readable.from([Buffer.from(body)]);
    response.statusCode = tiktok ? 403 : 200;
    response.headers = { 'content-type': fx ? 'text/html' : 'video/mp4' };
    return { response, url };
  };
  const downloads = createDownloads({ config, db, log, signal, request });
  await downloads.withVideo(post, async ({ path, provider }) => {
    assert.equal(provider, 'fxTikTok');
    assert.equal(await readFile(path, 'utf8'), 'video file');
  });
  assert.deepEqual(calls, ['www.tikwm.com', 'tnktok.com', new URL(media).hostname]);
});

test('fxTikTok collects all carousel pages until the last page repeats', async () => {
  const signal = new AbortController().signal;
  const images = Array.from({ length: 12 }, (_, index) => 'https://offload.tnktok.com/image/' + index);
  const pages = [];
  const result = await fxTikTokMedia('https://www.tiktok.com/@example/photo/456', signal, async (url) => {
    const page = Number(url.searchParams.get('page') ?? 1);
    pages.push(page);
    const offset = (Math.min(page, 3) - 1) * 4;
    return {
      url,
      text: images.slice(offset, offset + 4).map((image) => '<meta property="og:image" content="' + image + '">').join(''),
    };
  });
  assert.deepEqual(pages, [1, 2, 3, 4]);
  assert.deepEqual(result, [{ images }]);
});

test('TikTok carousels upload photos in order, split albums and delete the source after delivery', async (t) => {
  const { config } = await fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const carousel = 'https://www.tiktok.com/@example/photo/456';
  const single = 'https://www.tiktok.com/@example/photo/457';
  const baseUrl = 'https://www.tikwm.com/api/';
  const images = Array.from({ length: 12 }, (_, index) => '/images/' + index + '.jpg');
  const calls = [];
  let failUpload = false;

  const downloads = createDownloads({
    config, db, log, signal,
    providers: [['tikwm', (url) => [{ baseUrl, images: url === single ? images.slice(0, 1) : images }]]],
    streamPhoto: async (url, path) => {
      assert.equal(new URL(url).origin, new URL(baseUrl).origin);
      await writeFile(path, new URL(url).pathname);
      return { contentType: 'image/jpeg', filename: 'tiktok.jpg' };
    },
  });
  const telegram = createTelegram('test-token', signal, { fetcher: async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1);
    const request = new Request(url, options);
    const multipart = request.headers.get('content-type').startsWith('multipart/form-data');
    const params = multipart ? Object.fromEntries(await request.formData()) : await request.json();
    const media = params.media ? JSON.parse(params.media) : [];
    const files = params.photo ? [params.photo] : media.map((photo) => params[photo.media.slice('attach://'.length)]);
    for (const file of files) assert.equal(file.type, 'image/jpeg');
    calls.push({ method, params, media, paths: await Promise.all(files.map((file) => file.text())) });
    if (failUpload && media.length === 2) {
      return Response.json({ ok: false, error_code: 400, description: 'Photo upload failed' }, { status: 400 });
    }
    return Response.json({ ok: true, result: true });
  } });
  const bot = createBot({ telegram, botUser: { id: 99 }, db, downloads, config, log, signal });
  const update = (text, type) => ({ message: {
    text, message_id: 42, chat: { id: 1, type }, from: { id: 1, first_name: 'Alice' },
  } });

  await bot.handle(update(carousel, 'supergroup'));
  const [first, second, deletion] = calls.filter(({ method }) => method !== 'sendChatAction');
  assert.deepEqual([first.method, second.method, deletion.method], ['sendMediaGroup', 'sendMediaGroup', 'deleteMessage']);
  assert.deepEqual(first.paths, images.slice(0, 10));
  assert.deepEqual(second.paths, images.slice(10));
  assert.equal(first.media[0].caption, 'Alice');
  assert.deepEqual(first.media[0].caption_entities, [{ type: 'code', offset: 0, length: 5 }]);
  assert.ok([...first.media.slice(1), ...second.media].every((photo) => photo.caption === undefined));
  assert.equal(deletion.params.message_id, 42);
  assert.deepEqual(await readdir(config.tempDir), []);

  calls.length = 0;
  await bot.handle(update(single, 'private'));
  const [photo] = calls.filter(({ method }) => method === 'sendPhoto');
  assert.deepEqual(photo.paths, images.slice(0, 1));
  assert.equal(photo.params.caption, undefined);
  assert.deepEqual(await readdir(config.tempDir), []);

  calls.length = 0;
  failUpload = true;
  await bot.handle(update(carousel, 'supergroup'));
  assert.deepEqual(calls.filter(({ method }) => method !== 'sendChatAction').map(({ method }) => method),
    ['sendMediaGroup', 'sendMediaGroup', 'sendMessage']);
  assert.deepEqual(await readdir(config.tempDir), []);
});

test('the chat action repeats while simultaneous requests in the same topic are pending', { timeout: 8000 }, async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const release = deferred();
  const secondAction = deferred();
  const calls = [];
  const bot = createBot({
    telegram: { call: async (method, params, options) => {
      calls.push({ method, params, options });
      if (method === 'sendChatAction' && calls.filter((call) => call.method === method).length === 2) {
        secondAction.resolve();
      }
    } },
    botUser: { id: 99, username: 'TestDownloaderBot' },
    db, log, signal: new AbortController().signal, config: { adminIds: new Set() },
    downloads: { withVideo: async (url, deliver) => {
      await release.promise;
      return deliver({ fileId: 'cached', fileKind: 'video' });
    } },
  });
  const update = (text, id) => ({ message: {
    text, message_id: id, chat: { id: 42 }, from: { id }, is_topic_message: true, message_thread_id: 17,
  } });
  const work = Promise.all([bot.handle(update(post, 11)), bot.handle(update(reel, 12))]);
  try {
    assert.deepEqual(calls.map(({ method }) => method), ['sendChatAction']);
    // The production heartbeat is unref'ed, so keep the test process alive until it ticks.
    const keepAlive = setTimeout(() => secondAction.reject(new Error('Missing upload status refresh')), 7000);
    try {
      await secondAction.promise;
    } finally {
      clearTimeout(keepAlive);
    }
    assert.deepEqual(calls.map(({ method }) => method), ['sendChatAction', 'sendChatAction']);
  } finally {
    release.resolve();
    await work;
  }
  assert.ok(calls.slice(0, 2).every(({ options }) => options.signal.aborted));
  assert.deepEqual(calls.filter(({ method }) => method === 'deleteMessage').map(({ params }) => params.message_id), [11, 12]);
});

test('polling preserves pending updates and acknowledges them by offset', async () => {
  const controller = new AbortController();
  const received = [];
  const telegram = { call: async (method, params) => {
    if (method === 'deleteWebhook') {
      assert.equal(params.drop_pending_updates, false);
    } else if (params.offset === 0) {
      assert.equal(params.timeout, 25);
      return [{ update_id: 23 }];
    } else {
      assert.equal(params.offset, 24);
      controller.abort();
      return [];
    }
  } };
  await poll(telegram, (update) => received.push(update.update_id), controller.signal, log);
  assert.deepEqual(received, [23]);
  assert.deepEqual(findLinks({
    text: [
      `Here: (${post}). https://vt.tiktok.com/Short/ ${reel}`,
      'https://instagram.com/p/photo/ https://tiktok.com.bad.example/blocked',
      'https://www.youtube.com/watch?v=xAbCdEf_123 https://youtube.com/shorts/abc',
      'https://youtube.com.bad.example/shorts/xAbCdEf_123',
    ].join(' '),
    entities: [{ type: 'text_link', url: 'https://m.tiktok.com/v/321.html' }, { type: 'text_link', url: short }],
  }), [post, 'https://vt.tiktok.com/Short/', reel, 'https://m.tiktok.com/v/321.html', short]);
});
