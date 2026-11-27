import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const levels = ['DEBUG', 'INFO', 'WARNING', 'ERROR'];

export function createLogger(config) {
  const { logPath } = config;
  mkdirSync(dirname(logPath), { recursive: true });
  const redact = (value) => [config.token, config.webhookSecret, config.rapidApiKey, config.ytDlpProxy].filter(Boolean)
    .reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(value));
  const write = (level, value) => {
    if (levels.indexOf(level) < levels.indexOf(config.logLevel)) return;
    const line = `${new Date().toISOString()} [${level}] ${redact(value).replace(/[\r\n]+/g, ' ')}`;
    console[level === 'ERROR' ? 'error' : 'log'](line);
    try {
      if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) >= 1_000_000) {
        renameSync(logPath, `${logPath}.1`);
      }
      appendFileSync(logPath, line + '\n');
    } catch (error) {
      console.error(`Unable to write bot log (${error.code}).`);
    }
  };
  return {
    debug: (value) => write('DEBUG', value),
    info: (value) => write('INFO', value),
    warn: (value) => write('WARNING', value),
    error: (value) => write('ERROR', value),
    tail() {
      try {
        return readFileSync(logPath, 'utf8').trimEnd().split('\n').slice(-40).join('\n');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return '';
      }
    },
  };
}
