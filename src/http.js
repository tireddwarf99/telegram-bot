import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

export const browserHeaders = { 'user-agent': 'Mozilla/5.0' };
export const tiktokHosts = new Set(['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'm.tiktok.com']);

const privateAddresses = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) privateAddresses.addSubnet(network, bits, 'ipv4');
privateAddresses.addSubnet('2001::', 23, 'ipv6');
privateAddresses.addSubnet('2001:db8::', 32, 'ipv6');
privateAddresses.addSubnet('2002::', 16, 'ipv6');
privateAddresses.addSubnet('3fff::', 20, 'ipv6');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return callback(error);
    const publicRecords = records.filter(({ address, family }) => family === 4
      ? !privateAddresses.check(address, 'ipv4')
      : globalV6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6'));
    if (!publicRecords.length) return callback(new Error('The remote hostname has no public address'));
    if (options.all) return callback(null, publicRecords);
    callback(null, publicRecords[0].address, publicRecords[0].family);
  });
}

const lookupPublic = promisify(publicLookup);

export function createMediaRequest(proxy, { resolvePublic = lookupPublic } = {}) {
  if (!proxy) return getResponse;
  const endpoint = URL.parse(proxy);
  const protocol = endpoint?.protocol;
  const http = protocol === 'http:' || protocol === 'https:';
  if (!http && !/^socks(?:4a?|5h?)?:$/.test(protocol ?? '')) {
    throw new Error('YTDLP_PROXY must be an HTTP(S) or SOCKS proxy URL');
  }
  const socksAgent = http ? null : new SocksProxyAgent(endpoint, { timeout: 15_000 });
  const ipv4Only = protocol === 'socks4:' || protocol === 'socks4a:';
  return (value, options) => {
    const signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(options?.signal ? [options.signal] : [])]);
    const agent = socksAgent ?? new HttpsProxyAgent(endpoint, { signal });
    return getResponse(value, { ...options, signal }, { agent, ipv4Only, resolvePublic });
  };
}

export function httpsUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing remote URL');
  const url = new URL(value.replaceAll('&amp;', '&'), base);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !url.hostname.includes('.') || isIP(url.hostname)) {
    throw new Error('Expected a public HTTPS URL');
  }
  return url;
}

export async function getResponse(value, { signal, allowedHosts, method = 'GET', headers = {}, body } = {}, proxy) {
  let url = httpsUrl(value instanceof URL ? value.href : value);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (allowedHosts && !allowedHosts.has(url.hostname)) throw new Error('Unexpected redirect hostname');
    let connection = { lookup: publicLookup, agent: false };
    if (proxy) {
      signal?.throwIfAborted();
      // Pin the CONNECT or SOCKS destination to an address approved by the public DNS filter.
      const addresses = await proxy.resolvePublic(url.hostname, { all: true });
      signal?.throwIfAborted();
      const address = addresses.find(({ family }) => family === 4) ?? (proxy.ipv4Only ? null : addresses[0]);
      if (!address) throw new Error('The remote hostname has no public IPv4 address');
      connection = { hostname: address.address, servername: url.hostname, agent: proxy.agent };
    }
    const response = await new Promise((resolve, reject) => {
      const req = request(url, { ...connection, method, headers: { host: url.host, ...headers }, signal }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const { statusCode, headers: responseHeaders } = response;
    if (![301, 302, 303, 307, 308].includes(statusCode) || !responseHeaders.location) {
      return { response, url };
    }
    response.destroy();
    const next = httpsUrl(responseHeaders.location, url);
    if (next.origin !== url.origin) {
      // Never pass a provider's session cookies to another origin.
      const { cookie, ...otherHeaders } = headers;
      headers = otherHeaders;
      if (method !== 'GET' && (statusCode === 307 || statusCode === 308)) {
        throw new Error('Refusing to forward a form to another origin');
      }
    }
    if (statusCode === 303 || (method === 'POST' && (statusCode === 301 || statusCode === 302))) {
      const { 'content-length': length, 'content-type': type, ...otherHeaders } = headers;
      headers = otherHeaders;
      method = 'GET';
      body = undefined;
    }
    url = next;
  }
  throw new Error('Too many redirects');
}

export async function readText(response, maxBytes = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Remote response is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
