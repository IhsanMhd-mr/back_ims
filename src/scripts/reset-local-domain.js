#!/usr/bin/env node
/**
 * Deprecated wrapper retained so no stale SKU format (PRD-xxx / VAR-xxx)
 * remains in untracked workspace scripts. Use `seed-local-dev.js` for
 * deterministic, idempotent local development seeding after `db-migrate.js up`.
 */
import sequelize from '../config/db.js';
import { runLocalDevSeed } from './seed-local-dev.js';

const usersOnly = process.argv.includes('--users-only');

runLocalDevSeed({ usersOnly })
  .then(async (summary) => {
    console.log(JSON.stringify(summary, null, 2));
    await sequelize.close();
  })
  .catch(async (err) => {
    console.error('[LOCAL SEED FAILED]', err.message);
    await sequelize.close().catch(() => {});
    process.exit(1);
  });
