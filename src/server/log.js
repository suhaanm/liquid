// Logging with levels, as plain text (default) or one JSON object per line for log collectors
// (LIQUID_LOG_FORMAT=json). LIQUID_LOG_LEVEL: error, warn, info (default) or debug. Console-compatible, so any code
// that takes `log = console` takes this too.
import util from 'node:util';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

export function createLogger({ format = process.env.LIQUID_LOG_FORMAT, level = process.env.LIQUID_LOG_LEVEL, out = process.stdout, err = process.stderr, base = {} } = {}) {
  const json = String(format || '').toLowerCase() === 'json';
  const max = LEVELS[String(level || 'info').toLowerCase()] ?? LEVELS.info;
  const write = (lvl, args, fields = {}) => {
    if (LEVELS[lvl] > max) return;
    const errObj = args.find((a) => a instanceof Error);
    if (json) {
      const msg = util.format(...args.map((a) => (a instanceof Error ? a.message : a))).replace(/^\[liquid\]\s*/, '');
      const line = { time: new Date().toISOString(), level: lvl, msg, ...base, ...fields };
      if (errObj && errObj.stack) line.stack = errObj.stack;
      (lvl === 'error' || lvl === 'warn' ? err : out).write(`${JSON.stringify(line)}\n`);
    } else (lvl === 'error' || lvl === 'warn' ? err : out).write(`${util.format(...args)}\n`);
  };
  const logger = {
    json,
    log: (...a) => write('info', a),
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
    debug: (...a) => write('debug', a),
    // A structured event: extra fields go into the JSON line (or after the message as text).
    event: (lvl, msg, fields = {}) => (json ? write(lvl, [msg], fields) : write(lvl, [`${msg} ${Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ')}`])),
    enabled: (lvl) => LEVELS[lvl] <= max,
  };
  return logger;
}
