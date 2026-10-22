const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const log = (name, write) => (message) => {
    if (LEVELS[name] >= threshold) write(`${new Date().toISOString()} ${name.toUpperCase()} ${message}`);
  };
  return {
    debug: log('debug', console.log),
    info: log('info', console.log),
    warn: log('warn', console.warn),
    error: log('error', console.error),
  };
}
