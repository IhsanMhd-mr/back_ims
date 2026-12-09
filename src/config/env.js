import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_ROOT = path.resolve(__dirname, '../..');

export const VALID_DEPLOYMENT_MODES = Object.freeze([
  'local',
  'cloud-db',
  'hosted-backend',
  'staging',
  'production',
]);

export const CLOUD_DB_REQUIRED_MODES = new Set([
  'cloud-db',
  'hosted-backend',
  'staging',
  'production',
]);

export const HOSTED_BACKEND_MODES = new Set([
  'hosted-backend',
  'staging',
  'production',
]);

export const STRICT_SECURITY_MODES = new Set([
  'staging',
  'production',
]);

const WEAK_JWT_SECRETS = new Set([
  '',
  'ims-local-dev-jwt-secret',
  'secret',
  'changeme',
  'your-jwt-secret',
  'replace-with-strong-random-secret',
  'development-secret',
  'test-secret',
]);

const parseBoolean = (val, fallback) => {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const normalized = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
};

const parseInteger = (val, fallback, { min = undefined, max = undefined } = {}) => {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const parsed = Number.parseInt(String(val).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (min !== undefined && parsed < min) return min;
  if (max !== undefined && parsed > max) return max;
  return parsed;
};

export const parseOriginList = (raw) => {
  if (!raw) return [];
  const parts = String(raw)
    .split(',')
    .map((s) => s.trim().replace(/^["']+|["']+$/g, ''))
    .filter(Boolean);
  const normalized = [];
  for (const part of parts) {
    try {
      const origin = new URL(part).origin;
      if (origin && origin !== 'null') {
        normalized.push(origin);
      }
    } catch {
      // Ignore malformed origin entries here; validator flags invalid origins in strict modes
    }
  }
  return Array.from(new Set(normalized));
};

export const isLocalHostName = (hostname) => {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
};

export const resolveHostLocation = (hostOrUrl) => {
  if (!hostOrUrl) return 'unverified';
  const raw = String(hostOrUrl).trim();
  if (!raw) return 'unverified';
  try {
    const parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(`http://${raw}`);
    if (!parsed.hostname || parsed.hostname === '0.0.0.0') return 'unverified';
    return isLocalHostName(parsed.hostname) ? 'local' : 'hosted';
  } catch {
    return 'unverified';
  }
};

export const resolveTrustedBackendLocation = ({ explicitLocation, bindHost }) => {
  if (explicitLocation) {
    const normalized = String(explicitLocation).trim().toLowerCase();
    if (normalized === 'local' || normalized === 'hosted') {
      return normalized;
    }
  }
  const cleanBind = String(bindHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (cleanBind === 'localhost' || cleanBind === '127.0.0.1' || cleanBind === '::1') {
    return 'local';
  }
  return 'unverified';
};

export const resolveDatabaseLocation = (dbConfig) => {
  if (!dbConfig) return 'unverified';
  if (dbConfig.connectionMode === 'url') {
    if (!dbConfig.url) return 'unverified';
    try {
      const parsed = new URL(dbConfig.url);
      if (!parsed.hostname) return 'unverified';
      return isLocalHostName(parsed.hostname) ? 'local' : 'hosted';
    } catch {
      return 'unverified';
    }
  }
  if (!dbConfig.host || String(dbConfig.host).trim() === '0.0.0.0') return 'unverified';
  return isLocalHostName(dbConfig.host) ? 'local' : 'hosted';
};

export const maskDatabaseTarget = (dbConfig) => {
  if (!dbConfig) return 'unconfigured';
  if (dbConfig.connectionMode === 'url' && dbConfig.url) {
    try {
      const parsed = new URL(dbConfig.url);
      const dbName = parsed.pathname?.replace(/^\//, '') || 'postgres';
      const port = parsed.port || '5432';
      return `${parsed.hostname}:${port}/${dbName} (ssl=${dbConfig.ssl ? 'on' : 'off'})`;
    } catch {
      return 'invalid-database-url';
    }
  }
  return `${dbConfig.host || 'localhost'}:${dbConfig.port || 5432}/${dbConfig.name || 'unknown'} (ssl=${dbConfig.ssl ? 'on' : 'off'})`;
};

/**
 * Load dotenv files deterministically without overwriting already-supplied
 * process environment variables (so CLI overrides & hosting platform env vars win).
 *
 * Resolution precedence:
 * 1. Explicit process.env variables set by caller / hosting platform
 * 2. Explicit IMS_ENV_FILE (if provided)
 * 3. back_ims/.env.<IMS_ENV> (if IMS_ENV is specified and file exists)
 * 4. back_ims/.env (default fallback for seamless `npm run dev` / `npm start`)
 */
export function loadEnvironmentFiles(envObj = process.env) {
  const loadedFiles = [];
  const missingModeFiles = [];
  const explicitFile = envObj.IMS_ENV_FILE ? path.resolve(BACKEND_ROOT, envObj.IMS_ENV_FILE) : null;

  if (explicitFile) {
    if (!fs.existsSync(explicitFile)) {
      throw new Error(`Configured IMS_ENV_FILE does not exist: ${explicitFile}`);
    }
    dotenv.config({ path: explicitFile, processEnv: envObj, override: false });
    loadedFiles.push(explicitFile);
    return { loadedFiles, missingModeFiles };
  }

  const rawRequestedMode = String(envObj.IMS_ENV || '').trim().toLowerCase();

  if (rawRequestedMode && rawRequestedMode !== 'local') {
    // Non-local modes NEVER load back_ims/.env silently. Only .env.<mode> or platform env vars apply.
    const modeCandidate = path.join(BACKEND_ROOT, `.env.${rawRequestedMode}`);
    if (fs.existsSync(modeCandidate)) {
      dotenv.config({ path: modeCandidate, processEnv: envObj, override: false });
      loadedFiles.push(modeCandidate);
    } else {
      missingModeFiles.push(`.env.${rawRequestedMode}`);
    }
    return { loadedFiles, missingModeFiles };
  }

  // Local mode (or unspecified mode when not running in production / cloud DB)
  const isImplicitNonLocal = envObj.NODE_ENV === 'production' || Boolean(envObj.DATABASE_URL);
  if (!rawRequestedMode && isImplicitNonLocal) {
    return { loadedFiles, missingModeFiles };
  }

  const localOverridePath = path.join(BACKEND_ROOT, '.env.local');
  if (fs.existsSync(localOverridePath)) {
    dotenv.config({ path: localOverridePath, processEnv: envObj, override: false });
    loadedFiles.push(localOverridePath);
  }

  const baseEnvPath = path.join(BACKEND_ROOT, '.env');
  if (fs.existsSync(baseEnvPath)) {
    dotenv.config({ path: baseEnvPath, processEnv: envObj, override: false });
    loadedFiles.push(baseEnvPath);
  }

  return { loadedFiles, missingModeFiles };
}

/**
 * Build and validate the centralized backend configuration from an env map.
 * Pure & testable: pass a custom `rawEnv` object to test any of the 5 modes without mutating process.env.
 */
export function buildBackendConfig(rawEnv = process.env, { loadedFiles = [], missingModeFiles = [] } = {}) {
  const errors = [];
  const warnings = [];

  // Infer mode cleanly when IMS_ENV is omitted:
  // - NODE_ENV=production -> 'production'
  // - DATABASE_URL set in non-production -> 'cloud-db'
  // - Otherwise -> 'local'
  const inferredMode = rawEnv.NODE_ENV === 'production'
    ? 'production'
    : (rawEnv.DATABASE_URL ? 'cloud-db' : 'local');

  const mode = String(rawEnv.IMS_ENV || inferredMode).trim().toLowerCase();
  if (!VALID_DEPLOYMENT_MODES.includes(mode)) {
    errors.push(
      `Invalid IMS_ENV="${rawEnv.IMS_ENV}". Expected one of: ${VALID_DEPLOYMENT_MODES.join(', ')}.`,
    );
  }

  const defaultNodeEnv = STRICT_SECURITY_MODES.has(mode) ? 'production' : 'development';
  const nodeEnv = String(rawEnv.NODE_ENV || defaultNodeEnv).trim().toLowerCase();
  if (mode === 'production' && nodeEnv !== 'production') {
    errors.push('NODE_ENV must be "production" when IMS_ENV="production".');
  }

  // Database configuration & strict non-fallback rules
  const databaseUrl = String(rawEnv.DATABASE_URL || '').trim();
  const dbHost = String(rawEnv.DB_HOST || 'localhost').trim();
  const dbPort = parseInteger(rawEnv.DB_PORT, 5432, { min: 1, max: 65535 });
  const dbName = String(rawEnv.DB_NAME || '').trim();
  const dbUser = String(rawEnv.DB_USER || '').trim();
  const dbPass = rawEnv.DB_PASS !== undefined ? String(rawEnv.DB_PASS) : '';

  const requiresCloudDb = CLOUD_DB_REQUIRED_MODES.has(mode);
  let connectionMode = 'discrete';

  if (requiresCloudDb) {
    // CRITICAL REQUIREMENT: Never silently fall back to local PostgreSQL in Modes 2, 3, 4, 5!
    if (!databaseUrl) {
      errors.push(
        `DATABASE_URL is required in IMS_ENV="${mode}". Refusing to fall back to local PostgreSQL (DB_HOST/DB_NAME).`,
      );
    } else {
      connectionMode = 'url';
      try {
        const parsedDbUrl = new URL(databaseUrl);
        if (!['postgres:', 'postgresql:'].includes(parsedDbUrl.protocol)) {
          errors.push(`DATABASE_URL must use postgres:// or postgresql:// protocol in IMS_ENV="${mode}".`);
        }
        if (isLocalHostName(parsedDbUrl.hostname) && parseBoolean(rawEnv.ALLOW_LOCAL_DB_IN_CLOUD_MODE, false) !== true) {
          errors.push(
            `DATABASE_URL points to local host "${parsedDbUrl.hostname}" while IMS_ENV="${mode}" requires a hosted PostgreSQL instance.`,
          );
        }
      } catch {
        errors.push('DATABASE_URL is not a valid connection URI.');
      }
    }
  } else {
    // MODE 1 — LOCAL
    if (databaseUrl) {
      connectionMode = 'url';
      try {
        const parsedDbUrl = new URL(databaseUrl);
        if (!isLocalHostName(parsedDbUrl.hostname)) {
          warnings.push(
            `IMS_ENV="local" is using a non-local DATABASE_URL host (${parsedDbUrl.hostname}). Consider IMS_ENV="cloud-db".`,
          );
        }
      } catch {
        errors.push('DATABASE_URL is not a valid connection URI.');
      }
    } else {
      connectionMode = 'discrete';
      if (!dbName || !dbUser || !dbPass) {
        errors.push('Missing required DB_NAME, DB_USER, or DB_PASS for local PostgreSQL connection.');
      }
    }
  }

  const sslDefault = requiresCloudDb || (databaseUrl.includes('sslmode=require'));
  const dbSsl = parseBoolean(rawEnv.DB_SSL, sslDefault);
  if (mode === 'production' && !dbSsl) {
    errors.push('DB_SSL must be enabled (true) in IMS_ENV="production".');
  }
  const dbSslRejectUnauthorized = parseBoolean(
    rawEnv.DB_SSL_REJECT_UNAUTHORIZED,
    mode === 'production',
  );

  // Auto-sync safety: NEVER auto-sync models in staging or production unless explicitly overridden (blocked in production)
  const autoSyncDefault = mode === 'local';
  const autoSyncRequested = parseBoolean(rawEnv.AUTO_SYNC_DB, autoSyncDefault);
  if (mode === 'production' && autoSyncRequested) {
    errors.push('AUTO_SYNC_DB cannot be enabled in IMS_ENV="production". Run controlled migrations instead.');
  }

  // Authentication & JWT validation
  const rawJwtSecret = String(rawEnv.JWT_SECRET || (mode === 'local' ? rawEnv.SECRET || '' : '')).trim();
  const jwtSecret = rawJwtSecret || (!STRICT_SECURITY_MODES.has(mode) ? 'ims-local-dev-jwt-secret' : '');

  if (STRICT_SECURITY_MODES.has(mode)) {
    if (!rawJwtSecret || WEAK_JWT_SECRETS.has(rawJwtSecret.toLowerCase()) || rawJwtSecret.length < 32) {
      errors.push(
        `JWT_SECRET must be explicitly set to a strong secret (>= 32 characters) in IMS_ENV="${mode}".`,
      );
    }
  } else if (!rawJwtSecret) {
    warnings.push(`JWT_SECRET not set in IMS_ENV="${mode}"; using local development secret.`);
  }

  const authRequiredDefault = true;
  const authRequired = parseBoolean(rawEnv.AUTH_REQUIRED, authRequiredDefault);
  if (STRICT_SECURITY_MODES.has(mode) && !authRequired) {
    errors.push(`AUTH_REQUIRED cannot be disabled in IMS_ENV="${mode}".`);
  }

  // CORS configuration
  const configuredOrigins = parseOriginList(rawEnv.ALLOWED_ORIGINS);
  let allowedOrigins = configuredOrigins;

  if (allowedOrigins.length === 0) {
    if (STRICT_SECURITY_MODES.has(mode) || mode === 'hosted-backend') {
      errors.push(`ALLOWED_ORIGINS must be explicitly configured in IMS_ENV="${mode}".`);
    } else {
      allowedOrigins = ['http://localhost:5173', 'http://localhost:4173', 'http://localhost:3000'];
    }
  }

  if (rawEnv.ALLOWED_ORIGINS && String(rawEnv.ALLOWED_ORIGINS).includes('*')) {
    errors.push('Wildcard (*) is not permitted in ALLOWED_ORIGINS when credentials/tokens are used.');
  }

  if (mode === 'production') {
    for (const origin of allowedOrigins) {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'https:') {
        errors.push(`Production ALLOWED_ORIGINS must use HTTPS (found "${origin}").`);
      }
      if (isLocalHostName(parsed.hostname)) {
        errors.push(`Production ALLOWED_ORIGINS must not contain localhost origin "${origin}".`);
      }
    }
  }

  const rawBackendLocation = String(rawEnv.BACKEND_LOCATION || '').trim().toLowerCase();
  if (rawBackendLocation && !['local', 'hosted'].includes(rawBackendLocation)) {
    errors.push(
      `Invalid BACKEND_LOCATION="${rawEnv.BACKEND_LOCATION}". Expected "local" or "hosted" (or omit to derive from loopback HOST or report "unverified").`,
    );
  }

  const port = parseInteger(rawEnv.PORT, 3000, { min: 1, max: 65535 });
  const trustProxy = parseBoolean(rawEnv.TRUST_PROXY, HOSTED_BACKEND_MODES.has(mode));
  const enforceHttps = parseBoolean(rawEnv.ENFORCE_HTTPS, STRICT_SECURITY_MODES.has(mode));

  const disabledModules = String(rawEnv.DISABLED_MODULES || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (errors.length > 0 && missingModeFiles.length > 0) {
    warnings.push(
      `Profile file ${missingModeFiles.join(', ')} was not found in back_ims/ (local .env is intentionally ignored in IMS_ENV="${mode}"). Provide environment variables directly or create back_ims/${missingModeFiles[0]}.`,
    );
  }

  const config = {
    env: {
      mode,
      nodeEnv,
      isLocal: mode === 'local',
      isCloudDb: mode === 'cloud-db',
      isHostedBackend: mode === 'hosted-backend',
      isStaging: mode === 'staging',
      isProduction: mode === 'production',
      isStrictSecurity: STRICT_SECURITY_MODES.has(mode),
      requiresCloudDb,
      loadedFiles,
      missingModeFiles,
    },
    server: {
      port,
      host: String(rawEnv.HOST || '0.0.0.0').trim(),
      bodyLimit: String(rawEnv.BODY_LIMIT || '2mb').trim(),
      requestTimeoutMs: parseInteger(rawEnv.REQUEST_TIMEOUT_MS, 30000, { min: 1000, max: 300000 }),
      shutdownTimeoutMs: parseInteger(rawEnv.SHUTDOWN_TIMEOUT_MS, 10000, { min: 1000, max: 60000 }),
      trustProxy,
      enforceHttps,
      publicBaseUrl: String(rawEnv.PUBLIC_API_URL || '').trim() || null,
    },
    db: {
      connectionMode,
      url: databaseUrl || null,
      host: dbHost,
      port: dbPort,
      name: dbName,
      user: dbUser,
      pass: dbPass,
      ssl: dbSsl,
      sslRejectUnauthorized: dbSslRejectUnauthorized,
      autoSync: mode === 'production' ? false : autoSyncRequested,
      logSql: parseBoolean(rawEnv.LOG_SQL, false),
      slowQueryThresholdMs: parseInteger(rawEnv.SLOW_QUERY_MS, STRICT_SECURITY_MODES.has(mode) ? 200 : 500, { min: 10 }),
      connectTimeoutMs: parseInteger(rawEnv.DB_CONNECT_TIMEOUT_MS, 10000, { min: 1000, max: 60000 }),
      statementTimeoutMs: parseInteger(rawEnv.DB_STATEMENT_TIMEOUT_MS, 30000, { min: 1000, max: 300000 }),
      pool: {
        max: parseInteger(rawEnv.DB_POOL_MAX, STRICT_SECURITY_MODES.has(mode) ? 15 : 10, { min: 1, max: 100 }),
        min: parseInteger(rawEnv.DB_POOL_MIN, requiresCloudDb ? 1 : 2, { min: 0, max: 50 }),
        acquire: parseInteger(rawEnv.DB_POOL_ACQUIRE_MS, 15000, { min: 1000, max: 120000 }),
        idle: parseInteger(rawEnv.DB_POOL_IDLE_MS, 10000, { min: 1000, max: 120000 }),
      },
    },
    auth: {
      jwtSecret,
      jwtExpiresInSeconds: parseInteger(rawEnv.JWT_EXPIRES_IN_SECONDS, 86400, { min: 300, max: 2592000 }),
      authRequired,
      allowPublicRegistration: parseBoolean(rawEnv.ALLOW_PUBLIC_REGISTRATION, false),
      bcryptRounds: parseInteger(rawEnv.BCRYPT_ROUNDS, 10, { min: 10, max: 14 }),
      loginRateLimitWindowMs: parseInteger(rawEnv.LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000, { min: 1000 }),
      loginRateLimitMax: parseInteger(rawEnv.LOGIN_RATE_LIMIT_MAX, STRICT_SECURITY_MODES.has(mode) ? 10 : 30, { min: 1 }),
      apiRateLimitWindowMs: parseInteger(rawEnv.API_RATE_LIMIT_WINDOW_MS, 60 * 1000, { min: 1000 }),
      apiRateLimitMax: parseInteger(rawEnv.API_RATE_LIMIT_MAX, STRICT_SECURITY_MODES.has(mode) ? 300 : 1200, { min: 10 }),
    },
    cors: {
      allowedOrigins,
    },
    modules: {
      disabledModules,
      enableCronJobs: parseBoolean(rawEnv.ENABLE_CRON_JOBS, true),
    },
    cache: {
      useRedis: parseBoolean(rawEnv.USE_REDIS, false),
      redisUrl: String(rawEnv.REDIS_URL || '').trim() || null,
      defaultTtlSeconds: parseInteger(rawEnv.CACHE_TTL_SECONDS, 60, { min: 1, max: 3600 }),
    },
    logging: {
      level: String(rawEnv.LOG_LEVEL || (STRICT_SECURITY_MODES.has(mode) ? 'info' : 'debug')).trim().toLowerCase(),
      format: String(rawEnv.LOG_FORMAT || (STRICT_SECURITY_MODES.has(mode) ? 'json' : 'pretty')).trim().toLowerCase(),
    },
    validation: {
      valid: errors.length === 0,
      errors,
      warnings,
    },
  };

  config.db.location = resolveDatabaseLocation(config.db);
  config.db.maskedTarget = maskDatabaseTarget(config.db);
  config.server.location = resolveTrustedBackendLocation({
    explicitLocation: rawBackendLocation,
    bindHost: config.server.host,
  });
  return Object.freeze(config);
}

const envLoadResult = loadEnvironmentFiles(process.env);
export const config = buildBackendConfig(process.env, envLoadResult);

export function assertValidBackendConfig(cfg = config) {
  if (!cfg.validation.valid) {
    const details = cfg.validation.errors.map((e) => `  - ${e}`).join('\n');
    const err = new Error(
      `[ConfigValidation] Invalid configuration for IMS_ENV="${cfg.env.mode}":\n${details}`,
    );
    err.code = 'INVALID_BACKEND_CONFIG';
    err.validationErrors = cfg.validation.errors;
    throw err;
  }
  return cfg;
}

export default config;
