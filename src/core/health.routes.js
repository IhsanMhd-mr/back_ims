import express from 'express';
import config from '../config/env.js';
import { checkDatabaseHealth } from '../config/db.js';
import { getMigrationStatusSummary } from '../scripts/db-migrate.js';

function getTrustedTopology() {
  // Never trust client-supplied Host / X-Forwarded-Host headers or PUBLIC_API_URL (which may be a tunnel).
  // Location comes strictly from BACKEND_LOCATION or a loopback bind HOST, else "unverified".
  return {
    backendLocation: config.server.location || 'unverified',
    databaseLocation: config.db.location || 'unverified',
  };
}

export function createHealthRouter({ sequelize, getServerState }) {
  const router = express.Router();

  const livenessHandler = (req, res) => {
    const state = getServerState();
    res.locals.noCache = true;
    return res.status(state.shuttingDown ? 503 : 200).json({
      success: !state.shuttingDown,
      status: state.shuttingDown ? 'SHUTTING_DOWN' : 'LIVE',
      environment: config.env.mode,
      topology: getTrustedTopology(),
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  };

  router.get('/', livenessHandler);
  router.get('/live', livenessHandler);

  router.get('/ready', async (req, res) => {
    res.locals.noCache = true;
    const state = getServerState();

    const dbHealth = await checkDatabaseHealth(sequelize);
    let migrationHealth = {
      schemaReady: false,
      appliedCount: 0,
      totalDefined: 0,
    };

    if (dbHealth.connected) {
      try {
        const migSummary = await getMigrationStatusSummary(sequelize);
        migrationHealth = {
          schemaReady: migSummary.schemaReady,
          migrationsTracked: migSummary.migrationsTablePresent,
          appliedCount: migSummary.appliedCount,
          totalDefined: migSummary.totalDefined,
          pendingCount: migSummary.pendingMigrations.length,
        };
      } catch {
        migrationHealth = {
          schemaReady: false,
          appliedCount: 0,
          totalDefined: 0,
        };
      }
    }

    const modulesHealth = {
      initialized: Boolean(state.initialized && state.moduleMetadata),
      enabledCount: state.moduleMetadata?.enabled?.length || 0,
      disabledCount: state.moduleMetadata?.disabled?.length || 0,
    };

    const isReady =
      !state.shuttingDown &&
      state.initialized &&
      config.validation.valid &&
      dbHealth.connected &&
      migrationHealth.schemaReady &&
      modulesHealth.initialized;

    return res.status(isReady ? 200 : 503).json({
      success: isReady,
      status: isReady ? 'READY' : 'NOT_READY',
      environment: config.env.mode,
      topology: getTrustedTopology(),
      checks: {
        config: { valid: config.validation.valid },
        database: {
          connected: dbHealth.connected,
          location: config.db.location || 'unverified',
          latencyMs: dbHealth.latencyMs,
          ...(dbHealth.errorCode ? { code: dbHealth.errorCode } : {}),
        },
        migrations: migrationHealth,
        modules: modulesHealth,
      },
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}

export default createHealthRouter;
