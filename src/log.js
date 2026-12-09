import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const levels = ['DEBUG', 'INFO', 'WARNING', 'ERROR'];
const maxLogBytes = 1_000_000;
const tailReadBytes = 16_384;

export function createLogger(config) {
  const { logPath } = config;
  const secrets = [...new Set([config.token, config.webhookSecret, config.rapidApiKey, config.ytDlpCookiesB64]
    .filter(Boolean)
    .flatMap((secret) => [secret, encodeURIComponent(secret)]))];
  let pending = Promise.resolve();
  let queued = 0;
  let size;

  function redact(value) {
    return secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value))
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
  }

  function write(level, value) {
    if (levels.indexOf(level) < levels.indexOf(config.logLevel)) return;
    const line = `${new Date().toISOString()} [${level}] ${redact(value).replace(/[\r\n]+/g, ' ')}\n`;
    console[level === 'ERROR' ? 'error' : 'log'](line.trimEnd());
    if (queued >= 256) return;
    queued++;
    pending = pending.then(async () => {
      if (size === undefined) {
        await mkdir(dirname(logPath), { recursive: true });
        try { size = (await stat(logPath)).size; }
        catch (error) { if (error.code !== 'ENOENT') throw error; size = 0; }
      }
      if (size >= maxLogBytes) {
        await rename(logPath, logPath + '.1');
        size = 0;
      }
      await appendFile(logPath, line);
      size += Buffer.byteLength(line);
    }).catch((error) => {
      size = undefined;
      console.error(`Unable to write bot log (${error.code}).`);
    }).finally(() => { queued--; });
  }

  return {
    debug: (value) => write('DEBUG', value),
    info: (value) => write('INFO', value),
    warn: (value) => write('WARNING', value),
    error: (value) => write('ERROR', value),
    async tail() {
      await pending;
      let file;
      try {
        file = await open(logPath);
        const { size: fileSize } = await file.stat();
        if (fileSize === 0) return '';
        const length = Math.min(tailReadBytes, fileSize);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(buffer, 0, length, fileSize - length);
        const text = redact(buffer.toString('utf8', 0, bytesRead));
        const lines = (fileSize > length ? text.slice(text.indexOf('\n') + 1) : text).trimEnd().split('\n');
        return lines.slice(-40).join('\n');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return '';
      } finally {
        await file?.close();
      }
    },
  };
}
