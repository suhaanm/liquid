// Logging with levels, as plain text (default) or one JSON object per line for log collectors
// (LIQUID_LOG_FORMAT=json). LIQUID_LOG_LEVEL: error, warn, info (default) or debug. Console-compatible, so any code
// that takes `log = console` takes this too.
import util from 'node:util';
import crypto from 'node:crypto';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
// Google Cloud Logging reads "severity" (and other collectors map it too): without it every line is "Default".
const SEVERITY = { error: 'ERROR', warn: 'WARNING', info: 'INFO', debug: 'DEBUG' };

export function createLogger({ format = process.env.LIQUID_LOG_FORMAT, level = process.env.LIQUID_LOG_LEVEL, out = process.stdout, err = process.stderr, base = {} } = {}) {
  const json = String(format || '').toLowerCase() === 'json';
  const max = LEVELS[String(level || 'info').toLowerCase()] ?? LEVELS.info;
  const write = (lvl, args, fields = {}) => {
    if (LEVELS[lvl] > max) return;
    const errObj = args.find((a) => a instanceof Error);
    if (json) {
      const msg = util.format(...args.map((a) => (a instanceof Error ? a.message : a))).replace(/^\[liquid\]\s*/, '');
      const line = { time: new Date().toISOString(), level: lvl, severity: SEVERITY[lvl], msg, ...base, ...fields };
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

// The W3C trace context a request arrived with (traceparent, set by OpenTelemetry, Datadog, load balancers…, or
// Google's X-Cloud-Trace-Context), as log fields: traceId and spanId tie Liquid's lines to the trace of the request
// that caused them. With GOOGLE_CLOUD_PROJECT set, the fields Cloud Logging links to its trace view are added.
export function traceFields(headers = {}, env = process.env) {
  let traceId = null; let spanId = null; let sampled = false; let m;
  if ((m = String(headers.traceparent || '').trim().toLowerCase().match(/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/)) && m[1] !== 'ff' && !/^0+$/.test(m[2]) && !/^0+$/.test(m[3])) {
    [traceId, spanId, sampled] = [m[2], m[3], (parseInt(m[4], 16) & 1) === 1];
  } else if ((m = String(headers['x-cloud-trace-context'] || '').trim().toLowerCase().match(/^([0-9a-f]{32})(?:\/(\d{1,20}))?(?:;o=([01]))?$/)) && !/^0+$/.test(m[1])) {
    [traceId, spanId, sampled] = [m[1], m[2] ? BigInt.asUintN(64, BigInt(m[2])).toString(16).padStart(16, '0') : null, m[3] === '1'];
  }
  if (!traceId) return {};
  const out = { traceId, ...(spanId ? { spanId } : {}) };
  const project = env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT;
  if (project) Object.assign(out, { 'logging.googleapis.com/trace': `projects/${project}/traces/${traceId}`, ...(spanId ? { 'logging.googleapis.com/spanId': spanId } : {}), 'logging.googleapis.com/trace_sampled': sampled });
  return out;
}

// A traceparent header for a request Liquid makes on behalf of one it received (to the AI provider, the app's API):
// the same trace, a new span, so the trace shows the whole path. Null when the request carried no trace.
export function traceparentFor(headers = {}) {
  const f = traceFields(headers, { GOOGLE_CLOUD_PROJECT: '-' });
  return f.traceId ? `00-${f.traceId}-${crypto.randomBytes(8).toString('hex')}-${f['logging.googleapis.com/trace_sampled'] ? '01' : '00'}` : null;
}
