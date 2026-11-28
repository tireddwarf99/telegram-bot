import { openAsBlob } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export class TelegramError extends Error {
  constructor(method, code, description, retryAfter) {
    super(`${method} (${code}): ${description}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function isInvalidFile(error) {
  return error instanceof TelegramError && error.code === 400 &&
    /wrong (?:remote )?file identif|file reference|file[_ ]id(?: is)? invalid|invalid file[_ ]id|file_id belongs/i.test(error.message);
}

export function createTelegram(token, signal, { fetcher = fetch, base = 'https://api.telegram.org' } = {}) {
  async function call(method, params = {}, { file, files = file ? [file] : [], signal: requestSignal = signal } = {}) {
    const signals = requestSignal === signal ? [signal] : [requestSignal, signal];
    const stopped = AbortSignal.any(signals);
    let body;
    let headers;
    if (files.length) {
      body = new FormData();
      for (const [name, value] of Object.entries(params)) {
        body.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      for (const { field, path, contentType = 'video/mp4', filename = 'tiktok.mp4' } of files) {
        body.set(field, await openAsBlob(path, { type: contentType }), filename);
      }
    } else {
      headers = { 'content-type': 'application/json' };
      body = JSON.stringify(params);
    }

    for (let attempt = 0; ; attempt++) {
      const timeout = files.length ? 180_000 : method === 'getUpdates' ? 45_000 : 20_000;
      const requestOptions = {
        method: 'POST', body, headers, signal: AbortSignal.any([stopped, AbortSignal.timeout(timeout)]),
      };
      const response = await fetcher(`${base}/bot${token}/${method}`, requestOptions);
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok) return result.result;
      const code = result?.error_code ?? response.status;
      const retryAfter = result?.parameters?.retry_after;
      if (code === 429 && retryAfter > 0 && retryAfter <= 60 && attempt < 2) {
        await delay(retryAfter * 1000, undefined, { signal: stopped });
        continue;
      }
      throw new TelegramError(method, code, result?.description ?? 'Invalid or unsuccessful Bot API response', retryAfter);
    }
  }

  return { call };
}
