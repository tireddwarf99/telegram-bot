import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { telegramUploadLimit } from './config.js';
import { browserHeaders, getResponse, httpsUrl, tiktokHosts } from './http.js';
import { instagramId, isInstagramReel, resolveInstagram } from './instagram.js';
import { DownloadError, isTransient, remoteError } from './media-errors.js';
import {
  createInstagramProviders, createProviders, createYouTubeProviders, normalizeVideo, resolveTikTok, videoId,
} from './providers.js';

class TooLarge extends Error {}
const photoUploadLimit = 10_000_000;
const maxCarouselPhotos = 35;
const photoExtensions = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const tiktokShortHosts = new Set(['vm.tiktok.com', 'vt.tiktok.com']);
const tiktokPostPath = /^\/(?:@[^/]+\/(?:video|photo)\/\d+|(?:video|photo)\/\d+|v\/\d+(?:\.html)?|t\/[A-Za-z0-9_-]+)\/?$/i;

function isTikTokLink(url) {
  if (!tiktokHosts.has(url.hostname)) return false;
  if (tiktokShortHosts.has(url.hostname)) return /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  return tiktokPostPath.test(url.pathname);
}

function shortId(url) {
  return youtubeHosts.has(url.hostname) ? url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})\/?$/)?.[1] : undefined;
}

export function linkPlatform(url) {
  if (isTikTokLink(url)) return 'tiktok';
  if (isInstagramReel(url)) return 'instagram';
  if (shortId(url)) return 'youtube';
  return null;
}

function linkId(url, platform) {
  if (platform === 'youtube') return `youtube:${shortId(url)}`;
  return platform === 'instagram' ? instagramId(url.href) : videoId(url.href);
}

export function findLinks(message) {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];
  const candidates = [
    ...text.matchAll(/https?:\/\/[^\s<>"']+/gi),
  ].map(([url]) => url.replace(/[).,!?;\]}]+$/, ''));
  candidates.push(...entities.filter(({ type }) => type === 'text_link').map(({ url }) => url));
  const unique = new Map();
  for (const value of candidates) {
    const url = URL.parse(value ?? '');
    if (!url || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password || url.port || !linkPlatform(url)) continue;
    url.protocol = 'https:';
    url.hash = '';
    const key = linkId(url, linkPlatform(url)) ?? url.href;
    if (!unique.has(key)) unique.set(key, url.href);
  }
  return [...unique.values()];
}

async function streamVideo(video, path, signal, request, platform) {
  const defaultHeaders = platform === 'tiktok' ? { referer: 'https://www.tiktok.com/' } : {};
  const result = await streamMedia({ ...video, headers: { ...defaultHeaders, ...video.headers } }, path, signal, request, {
    kind: 'video',
    limit: telegramUploadLimit,
    accepts: (type) => !/^(?:text\/|image\/|audio\/|application\/(?:json|(?:vnd\.apple\.)?mpegurl))/i.test(type),
    limitError: new TooLarge('Video exceeds the Telegram upload limit'),
  });
  return result.size;
}

async function downloadPhoto(url, path, signal, request) {
  const { contentType } = await streamMedia(
    { url, headers: { referer: 'https://www.tiktok.com/', accept: 'image/jpeg,image/png,image/webp' } },
    path, signal, request, {
      kind: 'photo',
      limit: photoUploadLimit,
      accepts: (type) => photoExtensions.has(type),
      limitError: new Error('Photo exceeds the Telegram upload limit'),
    });
  return { contentType, filename: `tiktok.${photoExtensions.get(contentType)}` };
}

async function streamMedia(media, path, signal, request, { kind, limit, accepts, limitError }) {
  const { response } = await request(media.url, {
    headers: { ...browserHeaders, ...media.headers },
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  const contentType = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (response.statusCode !== 200) {
    response.destroy();
    throw remoteError(response.statusCode);
  }
  if (!accepts(contentType)) {
    response.destroy();
    throw new Error(`Provider did not return a ${kind} file`);
  }
  if (Number(response.headers['content-length']) > limit) {
    response.destroy();
    throw limitError;
  }

  let size = 0;
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > limit) return callback(limitError);
      callback(null, chunk);
    },
  });
  await pipeline(response, counter, createWriteStream(path, { flags: 'wx' }), { signal });
  if (size === 0) throw new Error(`Downloaded ${kind} is empty`);
  return { size, contentType };
}

export function createLimiter(max, signal) {
  let active = 0;
  const waiting = [];
  return async (action) => {
    signal?.throwIfAborted();
    if (!max) return action();
    if (active >= max) {
      await new Promise((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          const index = waiting.indexOf(wake);
          if (index !== -1) waiting.splice(index, 1);
          reject(signal.reason);
        };
        waiting.push(wake);
        signal?.addEventListener('abort', abort, { once: true });
      });
    } else {
      active++;
    }
    try {
      signal?.throwIfAborted();
      return await action();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createDownloads({
  config, db, log, signal,
  request = getResponse,
  providers = createProviders(config, undefined, request), instagramProviders = createInstagramProviders(config, undefined, request),
  youtubeProviders = createYouTubeProviders(config),
  stream = streamVideo, streamPhoto = downloadPhoto, resolve = resolveTikTok, resolveReel = resolveInstagram,
}) {
  const inflight = new Map();
  const limited = createLimiter(config.maxDownloads, signal);

  async function discard(path, recursive = false) {
    if (!path) return;
    try {
      await rm(path, { force: true, recursive });
    } catch (error) {
      log.warn(`Temporary file cleanup failed: ${error.code}`);
    }
  }

  async function discardPhotos(photos) {
    await Promise.all(photos.map(({ path }) => discard(path)));
  }

  async function materializePhotos(candidate, provider, id) {
    const urls = candidate.images.slice(0, maxCarouselPhotos).map((url) => httpsUrl(url, candidate.baseUrl).href);
    const photos = [];
    try {
      for (const url of urls) {
        signal.throwIfAborted();
        const photo = { path: join(config.tempDir, `photo-${randomUUID()}.img`) };
        photos.push(photo);
        Object.assign(photo, await streamPhoto(url, photo.path, signal, request));
      }
      return { id, provider, photos };
    } catch (error) {
      await discardPhotos(photos);
      throw error;
    }
  }

  async function materialize(candidate, provider, id, cacheKey, platform) {
    const path = join(config.tempDir, `media-${randomUUID()}.mp4`);
    let video;
    try {
      const metadata = candidate.download ? await candidate.download(path, signal) : candidate;
      if (metadata.oversized) {
        let url = null;
        try {
          url = httpsUrl(metadata.url, metadata.baseUrl).href;
        } catch {
          // Direct download button is optional when the provider did not expose a public URL.
        }
        video = { id: id ?? cacheKey, provider, url, hd: Boolean(metadata.hd) };
        throw new TooLarge('Video exceeds the Telegram upload limit');
      }
      video = normalizeVideo(metadata, provider, id);
      video.id ??= cacheKey;
      const size = candidate.download ? (await stat(path)).size : await stream(video, path, signal, request, platform);
      if (size === 0) throw new Error('Downloaded video is empty');
      if (size > telegramUploadLimit) throw new TooLarge('Video exceeds the Telegram upload limit');
      return { ...video, path, size };
    } catch (error) {
      await discard(path);
      if (error instanceof TooLarge) return { ...video, oversized: true };
      throw error;
    }
  }

  async function prepare(source, staleFileId) {
    signal.throwIfAborted();
    const url = new URL(source);
    const platform = linkPlatform(url);
    const canonical = platform === 'youtube'
      ? `https://www.youtube.com/shorts/${shortId(url)}`
      : await (platform === 'instagram' ? resolveReel : resolve)(source, signal, request);
    const id = linkId(new URL(canonical), platform);
    const cacheKey = id ?? `link:${url.hostname}${url.pathname}`;
    const cached = db.getCache(cacheKey, config.cacheTtl, id ? null : source);
    if (cached?.fileId && cached.fileId !== staleFileId) return cached;

    let oversized;
    if (cached && cached.url !== canonical) {
      try {
        const video = await materialize(cached, cached.provider, cached.id, cacheKey, platform);
        if (!video.oversized) return video;
        oversized = video;
      } catch (error) {
        log.debug(`Cached media expired or unavailable: ${error.message}`);
      }
    }

    const failures = [];
    const reasons = new Set();
    const remember = (error) => {
      if (error instanceof DownloadError) reasons.add(error.reason);
      if (isTransient(error)) reasons.add('temporary');
    };
    const chain = { instagram: instagramProviders, tiktok: providers, youtube: youtubeProviders }[platform];
    for (const [name, fetchCandidates] of chain) {
      signal.throwIfAborted();
      const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(config.providerTimeout)]);
      let candidates;
      try {
        candidates = await fetchCandidates(canonical, providerSignal);
      } catch (error) {
        remember(error);
        failures.push(`${name}: ${error.message}`);
        continue;
      }
      let reason = 'no usable video link';
      for (const candidate of candidates) {
        signal.throwIfAborted();
        let video;
        try {
          if (candidate.images?.length) return await materializePhotos(candidate, name, id);
          video = await materialize(candidate, name, id, cacheKey, platform);
        } catch (error) {
          remember(error);
          reason = error.message;
          continue;
        }
        if (video.oversized) {
          oversized ??= video;
          reason = 'video exceeds upload limit';
          continue;
        }
        try {
          if (video.id && config.cacheTtl) db.saveCache(source, video);
        } catch (error) {
          await discard(video.path);
          throw error;
        }
        log.debug(`Selected ${name} for video ${video.id ?? '(unknown ID)'}`);
        return video;
      }
      failures.push(`${name}: ${reason}`);
    }
    signal.throwIfAborted();
    if (oversized) return oversized;
    const reason = ['unsupported', 'empty', 'temporary'].find((value) => reasons.has(value));
    throw new DownloadError(failures.join(' | '), reason);
  }

  return {
    async withVideo(url, deliver, staleFileId) {
      const parsed = new URL(url);
      const key = JSON.stringify([linkId(parsed, linkPlatform(parsed)) ?? url, staleFileId ?? null]);
      let entry = inflight.get(key);
      if (!entry) {
        entry = { users: 0, job: limited(() => prepare(url, staleFileId)) };
        inflight.set(key, entry);
      }
      entry.users++;
      let video;
      try {
        video = await entry.job;
        return await deliver(video);
      } finally {
        if (--entry.users === 0) {
          inflight.delete(key);
          if (video?.photos) await discardPhotos(video.photos);
          else await discard(video?.path);
        }
      }
    },

    async sweep() {
      await mkdir(config.tempDir, { recursive: true });
      const cutoff = Date.now() - 3_600_000;
      for (const entry of await readdir(config.tempDir, { withFileTypes: true })) {
        const media = entry.isFile() && /^(?:(?:media|tiktok)-[0-9a-f-]{36}|[0-9a-f]{32})\.mp4$/i.test(entry.name);
        const photo = entry.isFile() && /^photo-[0-9a-f-]{36}\.img$/i.test(entry.name);
        const shorts = entry.isDirectory() && /^shorts-[a-z0-9]{6}$/i.test(entry.name);
        if (!media && !photo && !shorts) continue;
        const path = join(config.tempDir, entry.name);
        try {
          if ((await stat(path)).mtimeMs < cutoff) await discard(path, shorts);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      try {
        db.pruneCache(config.cacheTtl);
      } catch (error) {
        log.warn(`Cache pruning failed: ${error.message}`);
      }
    },
  };
}
