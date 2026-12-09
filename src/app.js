import express from 'express';
import cors from 'cors';
import config, { assertValidBackendConfig } from './config/env.js';
import sequelize, { testConnection } from './config/db.js';
import logger from './utils/logger.js';
import requestLogger from './middlewares/request.logger.js';
import idDisplayer from './middlewares/id.displayer.js';
import errorLogger from './middlewares/error.logger.js';
import cacheMiddleware from './middlewares/cache.middleware.js';
import authMiddleware from './middlewares/auth.middleware.js';
import {
  securityHeadersMiddleware,
  httpsEnforcementMiddleware,
  requestTimeoutMiddleware,
  apiRateLimiter,
} from './middlewares/security.middleware.js';
import { composeModules } from './core/moduleRegistry.js';
import { createHealthRouter } from './core/health.routes.js';
import applicationModules from './modules/index.js';

assertValidBackendConfig(config);

const app = express();
app.disable('x-powered-by');

if (config.server.trustProxy) {
  app.set('trust proxy', 1);
}

const serverState = {
  initialized: false,
  shuttingDown: false,
  moduleMetadata: null,
};

const allowedOriginsSet = new Set(config.cors.allowedOrigins);

app.use(securityHeadersMiddleware);
app.use(requestLogger);
app.use(idDisplayer);
app.use(httpsEnforcementMiddleware);
app.use(requestTimeoutMiddleware);

// Single, authoritative environment-specific CORS policy (no wildcard *.github.io or '*' fallback)
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOriginsSet.has(origin)) return callback(null, true);
      const corsErr = new Error('Origin is not permitted by CORS policy');
      corsErr.status = 403;
      corsErr.code = 'CORS_ORIGIN_DENIED';
      return callback(corsErr);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'X-Trace-Id', 'X-Total-Count', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'Retry-After'],
  }),
);

// Public infrastructure liveness & readiness probes (before rate limiting & auth)
app.use('/health', createHealthRouter({ sequelize, getServerState: () => serverState }));

app.use(apiRateLimiter);
app.use(express.json({ limit: config.server.bodyLimit }));

let httpServer = null;
let moduleContext = null;

const gracefulShutdown = async (signal) => {
  if (serverState.shuttingDown) return;
  serverState.shuttingDown = true;
  logger.info(`Received ${signal}. Starting graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit.');
    process.exit(1);
  }, config.server.shutdownTimeoutMs);
  if (typeof forceExitTimer.unref === 'function') {
    forceExitTimer.unref();
  }

  try {
    const reportingService = moduleContext?.getService?.('reporting-print');
    reportingService?.stopScheduledJobs?.();

    if (httpServer) {
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
      });
      logger.info('HTTP server closed cleanly.');
    }

    await sequelize.close();
    logger.info('PostgreSQL connection pool closed cleanly.');
    clearTimeout(forceExitTimer);
    process.exit(0);
  } catch (err) {
    logger.error('Error during graceful shutdown', { error: err });
    process.exit(1);
  }
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

const initializeServer = async () => {
  try {
    if (config.validation.warnings.length > 0) {
      for (const warning of config.validation.warnings) {
        logger.warn(`[ConfigWarning] ${warning}`);
      }
    }

    const isConnected = await testConnection();
    if (!isConnected) {
      throw new Error(`Database connection failed for mode="${config.env.mode}" (${config.db.maskedTarget})`);
    }

    app.use(cacheMiddleware);

    // Compose modular monolith modules before optional model sync
    moduleContext = await composeModules(app, applicationModules, {
      sequelize,
      authMiddleware,
    });
    serverState.moduleMetadata = moduleContext.metadata;

    if (config.db.autoSync) {
      await sequelize.sync({ force: false });
      logger.info('Database models synchronized (local auto-sync enabled)');
    } else {
      logger.info('Automatic model sync skipped (controlled migrations mode)');
    }

    logger.info(
      `[ModuleRegistry] Enabled modules (${moduleContext.metadata.enabled.length}): ${moduleContext.metadata.enabled.join(', ')}`,
    );
    if (moduleContext.metadata.disabled.length > 0) {
      logger.info(`[ModuleRegistry] Disabled modules: ${moduleContext.metadata.disabled.join(', ')}`);
    }

    // Unknown route 404 handler
    app.use((req, res) => {
      res.status(404).json({
        success: false,
        code: 'ROUTE_NOT_FOUND',
        message: `Route not found: ${req.method} ${req.originalUrl}`,
        traceId: req.traceId || req.requestId || 'no-trace',
      });
    });

    app.use(errorLogger);

    // Production-safe global error handler (never leaks secrets or stack traces)
    app.use((err, req, res, next) => {
      const traceId = req?.traceId || req?.requestId || 'no-trace';
      const status = Number(err?.status) || 500;
      const isClientError = status >= 400 && status < 500;

      res.status(status).json({
        success: false,
        ...(err?.code ? { code: err.code } : {}),
        message: isClientError ? err.message : 'Internal Server Error',
        traceId,
        ...(!config.env.isStrictSecurity && !isClientError
          ? { error: String(err?.message || err) }
          : {}),
      });
    });

    serverState.initialized = true;

    httpServer = app.listen(config.server.port, config.server.host, () => {
      logger.info(
        `IMS Backend listening on http://${config.server.host === '0.0.0.0' ? 'localhost' : config.server.host}:${config.server.port} [mode=${config.env.mode}, nodeEnv=${config.env.nodeEnv}]`,
      );
      const reportingService = moduleContext.getService('reporting-print');
      reportingService?.startScheduledJobs?.();
    });
  } catch (error) {
    logger.error('Server initialization failed', { error });
    process.exit(1);
  }
};

initializeServer();
