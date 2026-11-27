import { runBot } from './app.js';
import { loadConfig, loadLocalEnv } from './config.js';
import { createLogger } from './log.js';

const quit = new AbortController();
let log;

try {
  loadLocalEnv();
  const config = loadConfig();
  log = createLogger(config);
  process.once('SIGINT', () => quit.abort());
  process.once('SIGTERM', () => quit.abort());
  const seen = new Set();
  while (await runBot(config, log, quit.signal, seen)) {
    log.info('Restarting application');
  }
} catch (error) {
  if (log) log.error(error.message);
  else console.error(error.message);
  process.exitCode = 1;
}
