import config from '../config/env.js';

const LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const SENSITIVE_KEY_PATTERN = /pass(word)?|secret|token|authorization|cookie|database_url|api_key|private_key/i;

function redactMeta(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: value.code,
      ...(config.env.mode === 'local' ? { stack: value.stack } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMeta(item, depth + 1));
  }
  const cleaned = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      cleaned[k] = '[REDACTED]';
    } else {
      cleaned[k] = redactMeta(v, depth + 1);
    }
  }
  return cleaned;
}

function shouldLog(level) {
  const configuredThreshold = LEVELS[config.logging.level] ?? LEVELS.info;
  const msgPriority = LEVELS[level] ?? LEVELS.info;
  return msgPriority <= configuredThreshold;
}

function emit(level, message, meta = undefined) {
  if (!shouldLog(level)) return;
  const timestamp = new Date().toISOString();
  const safeMeta = meta !== undefined ? redactMeta(meta) : undefined;

  if (config.logging.format === 'json') {
    const payload = {
      timestamp,
      level,
      env: config.env.mode,
      message,
      ...(safeMeta && typeof safeMeta === 'object' ? { meta: safeMeta } : safeMeta !== undefined ? { meta: { value: safeMeta } } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (level === 'error') console.error(serialized);
    else if (level === 'warn') console.warn(serialized);
    else console.log(serialized);
    return;
  }

  const prefix = `[${timestamp}] [${level.toUpperCase()}] [${config.env.mode}]`;
  const writer = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (safeMeta !== undefined) {
    writer(`${prefix} ${message}`, safeMeta);
  } else {
    writer(`${prefix} ${message}`);
  }
}

export const logger = {
  log: (message, meta) => emit('info', message, meta),
  info: (message, meta) => emit('info', message, meta),
  warn: (message, meta) => emit('warn', message, meta),
  error: (message, meta) => emit('error', message, meta),
  debug: (message, meta) => emit('debug', message, meta),
};

export default logger;
