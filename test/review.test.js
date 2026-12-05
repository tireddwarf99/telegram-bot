import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findLinks, createLimiter } from '../src/downloads.js';
import { Database } from '../src/database.js';
import { fxTikTokMedia } from '../src/providers.js';
import { createBot } from '../src/bot.js';

const url = 'https://www.tiktok.com/@user/video/123';

test('tracking parameters do not duplicate a delivery', () => {
  assert.deepEqual(findLinks({ text: url + '?a=1 ' + url + '?b=2' }), [url + '?a=1']);
});

test('queued download cancels before the active download finishes', async () => {
  const controller = new AbortController();
  const limit = createLimiter(1, controller.signal);
  const gate = Promise.withResolvers();
  const active = limit(() => gate.promise);
  const queued = limit(() => assert.fail('queued action started'));
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  gate.resolve();
  await active;
});

test('changing image URLs cannot keep pagination alive indefinitely', async () => {
  let calls = 0;
  const [album] = await fxTikTokMedia(url.replace('video', 'photo'), new AbortController().signal, async endpoint => ({
    url: endpoint, text: '<meta property="og:image" content="https://example.com/img?t=' + (++calls) + '">',
  }));
  assert.equal(calls, 35);
  assert.equal(album.images.length, 35);
});

test('history pruning preserves lifetime totals and returning users become reachable', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.trackUser({ id: 1 });
  db.markUnreachable(1);
  assert.deepEqual(db.userIds(), []);
  db.trackUser({ id: 1 });
  assert.deepEqual(db.userIds(), [1]);
  db.record(1, url, null, 'success');
  db.sqlite.exec("UPDATE downloads SET created_at = '2000-01-01'");
  db.prune(60, 90);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM downloads').get().n, 0);
  assert.equal(db.stats().total_downloads, 1);
});

test('limits reject excess links before starting downloads', async () => {
  let downloads = 0;
  const replies = [];
  const bot = createBot({
    config: { adminIds: new Set() }, botUser: { id: 7 }, db: { trackUser() {}, isBanned() {}, record() {} },
    signal: new AbortController().signal, downloads: { async withVideo() { downloads++; return true; } },
    telegram: { async call(method, params) { if (method === 'sendMessage') replies.push(params.text); } },
  });
  const send = n => bot.handle({ message: { from: { id: 1 }, chat: { id: 1 }, text:
    Array.from({ length: n }, (_, i) => url + i).join(' ') } });
  await send(6); await send(5); await send(5); await send(1);
  assert.equal(downloads, 10);
  assert.equal(replies.length, 2);
});
