import { Sequelize } from 'sequelize';
import config, { assertValidBackendConfig } from './env.js';
import logger from '../utils/logger.js';

// Validate configuration immediately on startup so no invalid or incomplete
// deployment mode can silently fall back to local PostgreSQL or insecure defaults.
assertValidBackendConfig(config);

const createQueryLogger = (cfg) => (query, timing) => {
  const executionTime = timing || 0;
  if (cfg.env.isStrictSecurity && executionTime < cfg.db.slowQueryThresholdMs && !cfg.db.logSql) {
    return;
  }

  if (cfg.db.logSql || executionTime >= cfg.db.slowQueryThresholdMs) {
    const snippet = String(query || '').substring(0, 200);
    if (executionTime >= 1000) {
      logger.warn(`Slow SQL query (${executionTime}ms): ${snippet}`);
    } else {
      logger.debug(`SQL (${executionTime}ms): ${snippet}`);
    }
  }
};

export function createSequelizeInstance(cfg = config) {
  const dialectOptions = {
    connectionTimeoutMillis: cfg.db.connectTimeoutMs,
    statement_timeout: cfg.db.statementTimeoutMs,
    ...(cfg.db.ssl
      ? {
          ssl: {
            require: true,
            rejectUnauthorized: cfg.db.sslRejectUnauthorized,
          },
        }
      : {}),
  };

  const commonOptions = {
    dialect: 'postgres',
    logging: createQueryLogger(cfg),
    benchmark: true,
    pool: {
      max: cfg.db.pool.max,
      min: cfg.db.pool.min,
      acquire: cfg.db.pool.acquire,
      idle: cfg.db.pool.idle,
    },
    dialectOptions,
    native: false,
  };

  if (cfg.db.connectionMode === 'url') {
    if (!cfg.db.url) {
      throw new Error(`DATABASE_URL is required for IMS_ENV="${cfg.env.mode}"`);
    }
    return new Sequelize(cfg.db.url, commonOptions);
  }

  return new Sequelize(cfg.db.name, cfg.db.user, cfg.db.pass, {
    ...commonOptions,
    host: cfg.db.host,
    port: cfg.db.port,
  });
}

logger.info(
  `Configured PostgreSQL target for mode="${config.env.mode}": ${config.db.maskedTarget}`,
);

const sequelize = createSequelizeInstance(config);

export const testConnection = async (instance = sequelize) => {
  const startedAt = Date.now();
  try {
    await instance.authenticate();
    const latencyMs = Date.now() - startedAt;
    logger.info(`Database connection established (${latencyMs}ms)`);
    return true;
  } catch (error) {
    logger.error('Unable to connect to PostgreSQL database', {
      mode: config.env.mode,
      target: config.db.maskedTarget,
      code: error?.parent?.code || error?.original?.code || error?.name,
      message: error?.message,
    });
    return false;
  }
};

export const checkDatabaseHealth = async (instance = sequelize) => {
  const startedAt = Date.now();
  try {
    await instance.query('SELECT 1 AS ok');
    return {
      connected: true,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - startedAt,
      errorCode: error?.parent?.code || error?.original?.code || 'DB_UNREACHABLE',
    };
  }
};

export default sequelize;
