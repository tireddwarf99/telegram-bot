import { browserHeaders, getResponse, readText } from './http.js';
import { DownloadError, remoteError } from './media-errors.js';

const instagramHosts = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com', 'instagr.am']);
const looterHost = 'instagram-looter2.p.rapidapi.com';
const looterHosts = new Set([looterHost]);
const directReelPath = /^\/(?:(?!share\/)[A-Za-z0-9._]+\/)?reels?\/([A-Za-z0-9_-]+)\/?$/i;
const postPath = /^\/(?:(?!share\/)[A-Za-z0-9._]+\/)?p\/([A-Za-z0-9_-]+)\/?$/i;
const shareReelPath = /^\/share\/(?:reels?\/([A-Za-z0-9_-]+)|(?!reels?\/?$|p\/?$)([A-Za-z0-9_-]+))\/?$/i;

export function isInstagramReel(url) {
  return instagramHosts.has(url.hostname) && (directReelPath.test(url.pathname) || shareReelPath.test(url.pathname));
}

export function instagramId(url) {
  const parsed = URL.parse(url);
  const match = parsed && instagramHosts.has(parsed.hostname) ? parsed.pathname.match(directReelPath) : null;
  return match ? `instagram:${match[1]}` : null;
}

function canonicalReel(url) {
  const id = instagramId(url);
  return id ? `https://www.instagram.com/reel/${id.slice('instagram:'.length)}/` : null;
}

function canonicalPost(url) {
  const direct = canonicalReel(url);
  if (direct) return direct;
  const parsed = URL.parse(url);
  const match = parsed && instagramHosts.has(parsed.hostname) ? parsed.pathname.match(postPath) : null;
  return match ? `https://www.instagram.com/p/${match[1]}/` : null;
}

function resolvedTarget(url) {
  const direct = canonicalPost(url.href);
  if (direct) return direct;
  if (instagramHosts.has(url.hostname) && /^\/accounts\/login\/?$/i.test(url.pathname)) {
    const next = url.searchParams.get('next');
    const nextUrl = next ? URL.parse(next, 'https://www.instagram.com') : null;
    if (nextUrl) return canonicalPost(nextUrl.href);
  }
  return null;
}

export async function resolveInstagram(url, signal, request = getResponse) {
  const direct = canonicalReel(url);
  if (direct) return direct;
  try {
    const { response, url: resolved } = await request(url, {
      allowedHosts: instagramHosts, headers: browserHeaders,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    response.destroy();
    return resolvedTarget(resolved) ?? url;
  } catch {
    return url;
  }
}

export function kkInstagram(url) {
  const parsed = URL.parse(url);
  if (!parsed || !instagramHosts.has(parsed.hostname)) return [];
  const reel = parsed.pathname.match(directReelPath);
  const post = !reel ? parsed.pathname.match(postPath) : null;
  const shortcode = reel?.[1] ?? post?.[1];
  if (!shortcode) return [];
  const segment = reel ? 'reel' : 'p';
  return [{
    id: shortcode,
    url: `https://kkinstagram.com/${segment}/${shortcode}/`,
    headers: { 'user-agent': 'TelegramBot (like TwitterBot)', referer: 'https://www.instagram.com/' },
  }];
}

export async function instagramLooter(url, key, signal, request = getResponse) {
  const endpoint = new URL(`https://${looterHost}/post-dl`);
  endpoint.searchParams.set('link', url);
  const { response } = await request(endpoint, {
    headers: { 'x-rapidapi-key': key, 'x-rapidapi-host': looterHost },
    allowedHosts: looterHosts,
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw remoteError(response.statusCode);
  }

  const result = JSON.parse(await readText(response));
  const data = result?.data;
  if (!data || typeof data !== 'object') throw new Error('Instagram Looter2 returned an invalid response');
  const { medias } = data;
  if (!Array.isArray(medias) || medias.length === 0) {
    throw new DownloadError('Instagram Looter2 returned no media', 'empty');
  }
  const videos = medias.filter((media) => media?.type === 'video');
  if (!videos.length) throw new DownloadError('Instagram Looter2 returned no video media', 'unsupported');
  return videos.map(({ link }) => ({ url: link, headers: { referer: 'https://www.instagram.com/' } }));
}
