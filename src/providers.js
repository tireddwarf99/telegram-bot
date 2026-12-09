import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { telegramUploadLimit } from './config.js';
import { browserHeaders, getResponse, httpsUrl, readText, tiktokHosts } from './http.js';
import { instagramLooter, kkInstagram } from './instagram.js';
import { DownloadError, isTransient, remoteError } from './media-errors.js';

const runFile = promisify(execFile);
const ytDlpConnectionError = /(?:\b(?:connection reset|connection aborted|connection refused|remote end closed|broken pipe|timed out|timeout|network is unreachable|temporary failure in name resolution|\d+ bytes? missing|WinError 10054|connection .* forcibly closed|UNEXPECTED_EOF_WHILE_READING|EOF occurred in violation of protocol)\b|\[Errno (?:104|110|111)\])/i;
const snapTik = 'https://snaptik.app';
const musicalDown = 'https://musicaldown.com';
const sssTik = 'https://ssstik.io';
const maxCarouselPhotos = 35;

let ffmpegDetected;
export function hasFfmpeg() {
  if (ffmpegDetected === undefined) {
    const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    ffmpegDetected = !probe.error && probe.status === 0;
  }
  return ffmpegDetected;
}

export function videoId(url) {
  return URL.parse(url)?.pathname.match(/\/(?:video|photo|v)\/(\d+)(?=\/|\.html$|$)/)?.[1] ?? null;
}

export async function resolveTikTok(url, signal, request = getResponse) {
  const parsed = new URL(url);
  const isShort = parsed.hostname === 'vm.tiktok.com' || parsed.hostname === 'vt.tiktok.com' ||
    /^\/t\/[A-Za-z0-9_-]+\/?$/.test(parsed.pathname);
  if (!isShort) return url;
  try {
    const { response, url: resolved } = await request(url, {
      allowedHosts: tiktokHosts, headers: browserHeaders,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    response.destroy();
    return videoId(resolved.href) ? resolved.href : url;
  } catch {
    return url;
  }
}

async function getPage(url, signal, { form, referer, cookie, userAgent } = {}, request = getResponse) {
  const headers = { ...browserHeaders, accept: '*/*' };
  if (userAgent) headers['user-agent'] = userAgent;
  if (referer) headers.referer = referer;
  if (cookie) headers.cookie = cookie;
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    headers['content-length'] = Buffer.byteLength(body);
  }
  const { response, url: finalUrl } = await request(url, {
    method: form ? 'POST' : 'GET', headers, body, signal,
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw remoteError(response.statusCode);
  }
  return {
    text: await readText(response),
    url: finalUrl,
    cookie: response.headers['set-cookie']?.map((line) => line.split(';')[0]).join('; '),
  };
}

async function tikwm(url, signal, loadPage) {
  const endpoint = new URL('https://www.tikwm.com/api/');
  endpoint.search = new URLSearchParams({ url, hd: '1' });
  const page = await loadPage(endpoint, signal);
  const { code, data } = JSON.parse(page.text);
  if (code === 0 && Array.isArray(data?.images) && data.images.length) {
    return [{ images: data.images.slice(0, maxCarouselPhotos), baseUrl: page.url }];
  }
  if (code !== 0 || !data?.hdplay && !data?.play) {
    throw new DownloadError('No video in TikWM response', code === 0 ? 'empty' : 'failure');
  }
  const base = {
    id: data.id == null ? null : String(data.id), title: data.title,
    author: data.author?.nickname || data.author?.unique_id, duration: data.duration,
    music: data.music, thumbnail: data.cover || data.origin_cover,
  };
  return [
    data.hdplay && { ...base, url: data.hdplay, hd: true },
    data.play && data.play !== data.hdplay && { ...base, url: data.play, hd: false },
  ].filter(Boolean).map((video) => ({ ...video, baseUrl: page.url }));
}

async function tiklydown(url, signal, loadPage) {
  const endpoint = new URL('https://api.tiklydown.eu.org/api/download');
  endpoint.searchParams.set('url', url);
  const page = await loadPage(endpoint, signal);
  const data = JSON.parse(page.text);
  return [{
    id: data.id == null ? null : String(data.id), title: data.title, author: data.author?.nickname,
    url: data.video?.noWatermark || data.video?.watermark || data.video?.play,
    duration: data.duration, music: data.music?.playUrl, thumbnail: data.cover || data.thumbnail,
    baseUrl: page.url,
  }];
}

function htmlAttributes(tag) {
  return Object.fromEntries(Array.from(
    tag.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
    ([, key, doubleQuoted, singleQuoted]) => [key.toLowerCase(), doubleQuoted ?? singleQuoted],
  ));
}

function formToken(html, name) {
  for (const [input] of html.matchAll(/<input\b[^>]*>/gi)) {
    const attributes = htmlAttributes(input);
    if (attributes.name === name) return attributes.value;
  }
}

export async function fxTikTokMedia(source, signal, loadPage = getPage) {
  const url = new URL(source);
  const post = url.pathname.match(/^\/@[^/]+\/(photo|video)\/\d+(?=\/?$)/);
  const short = (['vm.tiktok.com', 'vt.tiktok.com'].includes(url.hostname) &&
    url.pathname.match(/^\/[A-Za-z0-9_-]+\/?$/)?.[0]) ||
    url.pathname.match(/^\/t\/[A-Za-z0-9_-]+\/?$/)?.[0];
  const path = post?.[0] || short;
  if (!path) return [];

  let endpoint = new URL(path, 'https://tnktok.com');
  const images = new Set();
  for (let index = 1; index <= maxCarouselPhotos && images.size < maxCarouselPhotos; index++) {
    signal.throwIfAborted();
    if (index > 1) endpoint.searchParams.set('page', index);
    const page = await loadPage(endpoint, signal, { userAgent: 'TelegramBot (like TwitterBot)' });
    if (page.url.hostname !== 'tnktok.com') return [];
    const tags = Array.from(page.text.matchAll(/<meta\b[^>]*>/gi), ([tag]) => {
      const { property, name, content } = htmlAttributes(tag);
      return { key: (property ?? name)?.toLowerCase(), content };
    });
    if (index === 1) {
      const video = tags.find(({ key, content }) => (key === 'og:video' || key === 'og:video:secure_url') && content);
      if (video && post?.[1] !== 'photo') return [{ url: video.content, baseUrl: page.url }];
      if (post?.[1] === 'video' || tags.some(({ key }) => /^og:video(?::|$)/.test(key ?? ''))) return [];
    }

    const previousSize = images.size;
    for (const { key, content } of tags) {
      if (images.size >= maxCarouselPhotos) break;
      if (key === 'og:image' && content) images.add(httpsUrl(content, page.url).href);
    }
    // fxTikTok repeats the last page when asked for a page beyond the end.
    if (images.size === previousSize) break;
    endpoint = new URL(page.url);
  }
  return images.size ? [{ images: [...images] }] : [];
}

function anchors(html) {
  return Array.from(html.matchAll(/<a\b([^>]*\bhref=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/a>/gi),
    ([, attributes, url, body]) => ({ attributes, url, label: body.replace(/<[^>]+>/g, ' ').trim() }));
}

function titleOf(html, pattern) {
  return html.match(pattern)?.[1]?.trim();
}

async function musicaldown(url, signal, loadPage) {
  const home = await loadPage(`${musicalDown}/en`, signal);
  const token = formToken(home.text, 'token');
  const form = { link: url, locale: 'en' };
  if (token) form.token = token;
  const page = await loadPage(`${musicalDown}/download`, signal, { form, referer: home.url.href, cookie: home.cookie });
  const links = anchors(page.text);
  const hd = links.find(({ label }) => /\bHD\b/i.test(label));
  const sd = links.find(({ label }) => /^Download(?:\s+Video)?(?:\s+\[No\s*Watermark\])?$/i.test(label));
  const title = titleOf(page.text, /<h3\b[^>]*>([^<]{3,200})<\/h3>/i);
  return [
    hd && { url: hd.url, hd: true, title },
    sd && sd.url !== hd?.url && { url: sd.url, hd: false, title },
  ].filter(Boolean).map((video) => ({ ...video, baseUrl: page.url }));
}

async function snaptik(url, signal, loadPage) {
  const home = await loadPage(`${snapTik}/en`, signal);
  const token = formToken(home.text, 'token');
  if (!token) throw new Error('SnapTik form token unavailable');
  const page = await loadPage(`${snapTik}/abc`, signal, {
    form: { url, lang: 'en', token }, referer: home.url.href, cookie: home.cookie,
  });
  return [{
    url: anchors(page.text).find(({ label }) => /^Download/i.test(label) && !/\b(?:MP3|Audio|App)\b/i.test(label))?.url,
    title: titleOf(page.text, /<span\b[^>]+class=["'][^"']*video-title[^"']*["'][^>]*>([^<]+)<\/span>/i),
    baseUrl: page.url,
  }];
}

async function ssstik(url, signal, loadPage) {
  const home = await loadPage(`${sssTik}/en`, signal);
  const token = formToken(home.text, 'tt');
  if (!token) throw new Error('SSSTik form token unavailable');
  const page = await loadPage(`${sssTik}/abc?url=dl`, signal, {
    form: { id: url, locale: 'en', tt: token }, referer: home.url.href, cookie: home.cookie,
  });
  const links = anchors(page.text);
  const hd = links.find(({ attributes }) => /\bid=["']hd_download["']/i.test(attributes));
  const sd = links.find(({ attributes, label }) => /\bwithout_watermark\b/i.test(attributes) && !/\b(?:Audio|MP3)\b/i.test(label));
  const title = titleOf(page.text, /<p\b[^>]+class=["']maintext["'][^>]*>([^<]*)<\/p>/i);
  return [
    hd && { url: hd.url, hd: true, title },
    sd && sd.url !== hd?.url && { url: sd.url, hd: false, title },
  ].filter(Boolean).map((video) => ({ ...video, baseUrl: page.url }));
}

async function dlpanda(url, signal, loadPage) {
  const page = await loadPage('https://dlpanda.com/wp-json/aio-dl/video-data/', signal, { form: { url } });
  const body = JSON.parse(page.text);
  const items = Array.isArray(body?.medias) ? body.medias : [body];
  return items.filter((item) => typeof item?.url === 'string' &&
    (/\.mp4(?:$|[?#])/i.test(item.url) || item.extension === 'mp4'))
    .map((item) => ({ url: item.url, title: body.title, baseUrl: page.url }));
}

function parseJsonLines(stdout) {
  const rows = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // Ignore non-JSON lines emitted by yt-dlp or plugins.
    }
  }
  return rows;
}

async function ytDlp(config, extractors, url, destination, signal, execute, extraArgs = [], ffmpeg = true) {
  const progressive = `b[ext=mp4][filesize<=?${telegramUploadLimit}][filesize_approx<=?${telegramUploadLimit}]`;
  const youtube = extractors === 'youtube';
  const splitVideo = 'bv[ext=mp4][width<=1280][height<=1280]';
  const mp4Audio = '(ba[ext=m4a]/ba[ext=mp4])';
  const format = youtube
    ? (ffmpeg
      ? [
        progressive, `(${splitVideo}[vcodec^=avc1]+${mp4Audio})`, `(${splitVideo}+${mp4Audio})`,
        `(bv[ext=mp4]+${mp4Audio})`, 'b[ext=mp4]', 'b', '(bv+ba)',
      ].join('/')
      : `${progressive}/b[ext=mp4]/b`)
    : `${progressive}/b[ext=mp4]`;
  const extra = [
    ...(youtube ? ['--js-runtimes', 'node', ...(ffmpeg ? ['--merge-output-format', 'mp4', '--remux-video', 'mp4'] : [])] : []),
    ...extraArgs,
  ];
  const outputTemplate = destination.replaceAll('%', '%%') + (youtube ? '.%(ext)s' : '');
  const fields = 'id,title,uploader,creator,duration,thumbnail,height,url,filesize,filesize_approx';
  let stdout;
  try {
    ({ stdout } = await execute(config.ytDlpPath, [
      '--ignore-config', '--use-extractors', extractors, '--no-playlist', '--no-warnings',
      '--no-progress', '--no-simulate', '--no-part', '--no-continue', '--socket-timeout', '15',
      '--format', format, ...extra,
      '--max-filesize', String(telegramUploadLimit), '--output', outputTemplate,
      '--print', `before_dl:%(.{${fields}})j`, '--print', `after_move:%(.{${fields},filepath})j`, '--', url,
    ], { signal, windowsHide: true, maxBuffer: 4_000_000 }));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('yt-dlp executable not found');
    if (signal.aborted) throw signal.reason;
    const detail = typeof error.stderr === 'string'
      ? error.stderr.split(/\r?\n/).findLast((line) => line.startsWith('ERROR:'))
      : null;
    if (detail) {
      const description = detail.slice('ERROR:'.length).trim()
        .replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 300);
      if (youtube && /requested format is not available|no suitable formats|no video formats found|ffmpeg is not installed/i.test(description)) {
        throw new DownloadError(description, 'unsupported');
      }
      const status = Number(description.match(/\bHTTP Error (\d{3})\b/i)?.[1]) || undefined;
      const reason = ytDlpConnectionError.test(description) ? 'temporary' : 'failure';
      throw Object.assign(new DownloadError(description, reason), { status });
    }
    throw new Error(`yt-dlp exited with code ${error.code ?? 'unknown'}`);
  }
  const rows = parseJsonLines(stdout);
  const complete = rows.findLast((info) => typeof info.filepath === 'string' && info.filepath);
  const info = complete ?? rows.at(-1);
  const oversized = !complete && (
    (info?.filesize ?? info?.filesize_approx ?? 0) > telegramUploadLimit ||
    /larger than max-filesize/i.test(stdout)
  );
  if (!complete && !oversized) throw new Error('yt-dlp did not download a file');
  return {
    id: info?.id == null ? null : String(info.id), title: info?.title, author: info?.uploader || info?.creator,
    duration: info?.duration, thumbnail: info?.thumbnail, url: info?.url || url,
    hd: (info?.height ?? 0) >= 720, oversized, filepath: complete?.filepath,
  };
}

function nativeProvider(config, extractors, execute = runFile, ffmpeg = true) {
  return ['yt-dlp', (url) => [{
    async download(destination, signal) {
      const until = AbortSignal.any([signal, AbortSignal.timeout(120_000 + config.providerTimeout)]);
      const attempt = async (retry = false) => {
        const extraArgs = retry ? ['--force-ipv4'] : [];
        if (extractors !== 'youtube') return ytDlp(config, extractors, url, destination, until, execute, extraArgs, ffmpeg);

        // FFmpeg and yt-dlp may leave separate audio and video files on a failed merge.
        const directory = await mkdtemp(join(dirname(destination), 'shorts-'));
        const output = join(directory, 'video');
        try {
          const youtubeArgs = [...extraArgs];
          if (config.ytDlpCookies || config.ytDlpCookiesPath) {
            // Write a writable temp copy so read-only secret files (e.g. Render /etc/secrets) work with yt-dlp.
            const cookiesFile = join(directory, 'cookies.txt');
            const cookieBytes = config.ytDlpCookies
              ? Buffer.from(config.ytDlpCookies, 'utf8')
              : await readFile(config.ytDlpCookiesPath);
            await writeFile(cookiesFile, cookieBytes, { mode: 0o600 });
            youtubeArgs.push('--cookies', cookiesFile);
          }
          const video = await ytDlp(config, extractors, url, output, until, execute, youtubeArgs, ffmpeg);
          if (!video.oversized) {
            const produced = resolve(directory, video.filepath || `${output}.mp4`);
            const rel = relative(directory, produced);
            if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
              throw new Error('yt-dlp produced a file outside the temporary directory');
            }
            await rename(produced, destination);
          }
          return video;
        } finally {
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        }
      };
      try {
        return await attempt();
      } catch (error) {
        if (until.aborted || (error.reason !== 'temporary' && !isTransient(error))) {
          throw error;
        }
        await rm(destination, { force: true });
        return attempt(true);
      }
    },
  }]];
}

export function createProviders(config, execute, request = getResponse) {
  const loadPage = (url, signal, options) => getPage(url, signal, options, request);
  const providers = [
    ['tikwm', tikwm], ['fxTikTok', fxTikTokMedia], ['tiklydown', tiklydown], ['musicaldown', musicaldown], ['snaptik', snaptik],
    ['ssstik', ssstik], ['dlpanda', dlpanda],
  ].map(([name, provider]) => [name, (url, signal) => provider(url, signal, loadPage)]);
  providers.push(nativeProvider(config, 'TikTok,vm.tiktok', execute));
  return providers;
}

export function createInstagramProviders(config, execute, request = getResponse) {
  const providers = [];
  if (config.rapidApiKey) {
    providers.push(['instagram-looter2', (url, signal) => instagramLooter(url, config.rapidApiKey, signal, request)]);
  }
  providers.push(['kkinstagram', kkInstagram], nativeProvider(config, 'Instagram,InstagramIOS', execute));
  return providers;
}

export function createYouTubeProviders(config, execute, { ffmpeg = hasFfmpeg() } = {}) {
  return [nativeProvider(config, 'youtube', execute, ffmpeg)];
}

export function normalizeVideo(candidate, provider, id) {
  const url = httpsUrl(candidate.url, candidate.baseUrl).href;
  const duration = Math.floor(Number(candidate.duration));
  return {
    id: id ?? (/^\d+$/.test(candidate.id ?? '') ? candidate.id : null),
    url, provider, hd: Boolean(candidate.hd),
    title: typeof candidate.title === 'string' ? candidate.title.slice(0, 2000) : null,
    author: typeof candidate.author === 'string' ? candidate.author.slice(0, 500) : null,
    duration: Number.isSafeInteger(duration) && duration > 0 ? duration : null,
    music: typeof candidate.music === 'string' ? candidate.music : null,
    thumbnail: typeof candidate.thumbnail === 'string' ? candidate.thumbnail : null,
    headers: Object.fromEntries(Object.entries(candidate.headers ?? {}).filter(([name, value]) =>
      ['user-agent', 'referer', 'origin', 'accept', 'accept-language'].includes(name.toLowerCase()) &&
      typeof value === 'string').map(([name, value]) => [name.toLowerCase(), value])),
  };
}
