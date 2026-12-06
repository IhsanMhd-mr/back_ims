#!/usr/bin/env node
import config, { assertValidBackendConfig } from '../config/env.js';
import sequelize from '../config/db.js';
import applicationModules from '../modules/index.js';
import { resolveModuleOrder, parseDisabledModules } from '../core/moduleRegistry.js';

export const MIGRATIONS = [
  {
    version: '20260101_001_core_models',
    name: 'Ensure core and active module tables exist (non-destructive sync)',
    async up(db) {
      const { ordered } = resolveModuleOrder(applicationModules, parseDisabledModules());
      const services = new Map();
      const ctx = {
        sequelize: db,
        getService: (name) => services.get(String(name).toLowerCase()) || null,
      };
      for (const mod of ordered) {
        if (typeof mod.initialize === 'function') {
          const api = await mod.initialize(ctx);
          services.set(mod.name.toLowerCase(), api || {});
        }
      }
      await db.sync({ force: false });
    },
  },
  {
    version: '20260823_002_billing_and_stock_lineage',
    name: 'Ensure billing lifecycle, source_batch_id, and partial unique ledger indexes',
    async up(db) {
      await db.query(`
        ALTER TABLE stock_records
          ADD COLUMN IF NOT EXISTS source_batch_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS item_sale_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS inventory_transaction_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS inventory_transaction_line_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS reversal_of_stock_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS entry_kind VARCHAR(32) DEFAULT 'ORIGINAL';
      `);
      await db.query(`
        ALTER TABLE item_sales
          ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;
      `);
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_sale_line
          ON stock_records (item_sale_id)
          WHERE item_sale_id IS NOT NULL
            AND source = 'SALES'
            AND movement_type = 'OUT'
            AND COALESCE(entry_kind, 'ORIGINAL') = 'ORIGINAL';
      `);
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_inventory_transaction_line
          ON stock_records (inventory_transaction_line_id)
          WHERE inventory_transaction_line_id IS NOT NULL
            AND COALESCE(entry_kind, 'ORIGINAL') = 'ORIGINAL';
      `);
    },
  },
  {
    version: '20261204_003_modular_negative_stock_and_idempotency',
    name: 'Ensure stock_batch_allocations, generic idempotency columns, and production_metadata',
    async up(db) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS stock_batch_allocations (
          id SERIAL PRIMARY KEY,
          outbound_stock_record_id INTEGER NOT NULL REFERENCES stock_records(id) ON DELETE CASCADE,
          source_batch_id INTEGER NULL REFERENCES stock_records(id) ON DELETE RESTRICT,
          item_type VARCHAR(32) NOT NULL CHECK (item_type IN ('PRODUCT', 'MATERIAL')),
          fk_id INTEGER NOT NULL,
          sku VARCHAR(255) NOT NULL,
          variant_id VARCHAR(255) NULL,
          allocated_qty NUMERIC(18, 4) NOT NULL CHECK (allocated_qty > 0),
          unit_cost NUMERIC(18, 4) NOT NULL DEFAULT 0,
          allocation_type VARCHAR(32) NOT NULL DEFAULT 'FIFO_BATCH'
            CHECK (allocation_type IN ('FIFO_BATCH', 'EXPLICIT_BATCH', 'UNMATCHED')),
          status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE'
            CHECK (status IN ('ACTIVE', 'REVERSED')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_outbound_record
          ON stock_batch_allocations (outbound_stock_record_id);
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_source_batch_status
          ON stock_batch_allocations (source_batch_id, status);
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_identity_status
          ON stock_batch_allocations (item_type, fk_id, status);
      `);
      await db.query(`
        ALTER TABLE idempotency_keys
          ADD COLUMN IF NOT EXISTS reference_type VARCHAR(64) NULL,
          ADD COLUMN IF NOT EXISTS reference_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS response_snapshot JSONB NULL;
      `);
      // Only alter conversion_records if the table exists (optional module safe)
      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'conversion_records'
          ) THEN
            ALTER TABLE conversion_records
              ADD COLUMN IF NOT EXISTS production_metadata JSONB NULL;
          END IF;
        END $$;
      `);
    },
  },
];

const REQUIRED_CORE_TABLES = [
  'user',
  'product',
  'material',
  'customer',
  'vendor',
  'stock_records',
  'stock_batch_allocations',
  'stock_current_values',
  'idempotency_keys',
];

async function ensureMigrationsTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(128) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      environment VARCHAR(64) NOT NULL,
      execution_ms INTEGER NOT NULL DEFAULT 0,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function getMigrationStatusSummary(db = sequelize) {
  const [tableRows] = await db.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'`,
  );
  const existingTables = new Set(tableRows.map((r) => r.table_name));
  const missingCoreTables = REQUIRED_CORE_TABLES.filter((t) => !existingTables.has(t));

  let appliedVersions = new Set();
  if (existingTables.has('schema_migrations')) {
    const [migRows] = await db.query('SELECT version FROM schema_migrations ORDER BY version ASC');
    appliedVersions = new Set(migRows.map((r) => r.version));
  }

  const pendingMigrations = MIGRATIONS
    .filter((m) => !appliedVersions.has(m.version))
    .map((m) => m.version);

  return {
    schemaReady: missingCoreTables.length === 0,
    migrationsTablePresent: existingTables.has('schema_migrations'),
    appliedCount: appliedVersions.size,
    totalDefined: MIGRATIONS.length,
    pendingMigrations,
    missingCoreTables,
  };
}

function printBanner(action) {
  console.log('==============================================================');
  console.log(` IMS DATABASE MIGRATION RUNNER — ACTION: ${action.toUpperCase()}`);
  console.log(` Environment Mode (IMS_ENV) : ${config.env.mode}`);
  console.log(` Node Environment (NODE_ENV): ${config.env.nodeEnv}`);
  console.log(` Target Database (Masked)   : ${config.db.maskedTarget}`);
  console.log('==============================================================');
}

async function runCli() {
  const args = process.argv.slice(2);
  const action = (args.find((a) => !a.startsWith('--')) || 'status').toLowerCase();
  const confirmProduction =
    args.includes('--confirm-production') ||
    process.env.CONFIRM_PRODUCTION_MIGRATION === 'YES';

  assertValidBackendConfig(config);
  printBanner(action);

  if (action === 'up' && config.env.isProduction && !confirmProduction) {
    console.error(
      '[SAFETY BLOCK] Refusing to run database migrations against IMS_ENV="production" without explicit confirmation.\n' +
        'Take a verified database backup first, then execute:\n' +
        '  IMS_ENV=production node src/scripts/db-migrate.js up --confirm-production',
    );
    process.exit(1);
  }

  try {
    await sequelize.authenticate();

    if (action === 'status') {
      const status = await getMigrationStatusSummary(sequelize);
      console.log('Schema Ready         :', status.schemaReady ? 'YES' : 'NO');
      console.log('Tracking Table       :', status.migrationsTablePresent ? 'PRESENT' : 'NOT INITIALIZED');
      console.log(`Applied Migrations   : ${status.appliedCount} / ${status.totalDefined}`);
      if (status.missingCoreTables.length > 0) {
        console.log('Missing Core Tables  :', status.missingCoreTables.join(', '));
      }
      if (status.pendingMigrations.length > 0) {
        console.log('Pending Migrations   :', status.pendingMigrations.join(', '));
      } else {
        console.log('Pending Migrations   : None');
      }
      await sequelize.close();
      process.exit(status.schemaReady ? 0 : 2);
    }

    if (action !== 'up') {
      console.error(`Unsupported migration command "${action}". Use "status" or "up".`);
      await sequelize.close();
      process.exit(1);
    }

    if (config.env.isProduction && !confirmProduction) {
      console.error(
        '[SAFETY BLOCK] Refusing to run database migrations against IMS_ENV="production" without explicit confirmation.\n' +
          'Take a verified database backup first, then execute:\n' +
          '  IMS_ENV=production node src/scripts/db-migrate.js up --confirm-production',
      );
      await sequelize.close();
      process.exit(1);
    }

    await ensureMigrationsTable(sequelize);
    const [appliedRows] = await sequelize.query('SELECT version FROM schema_migrations');
    const appliedSet = new Set(appliedRows.map((r) => r.version));

    let executed = 0;
    for (const migration of MIGRATIONS) {
      if (appliedSet.has(migration.version)) {
        console.log(`[SKIP] ${migration.version} (${migration.name}) — already recorded`);
        continue;
      }
      const started = Date.now();
      console.log(`[APPLYING] ${migration.version} — ${migration.name}...`);
      await migration.up(sequelize);
      const elapsed = Date.now() - started;
      await sequelize.query(
        `INSERT INTO schema_migrations (version, name, environment, execution_ms)
         VALUES (:version, :name, :env, :ms)
         ON CONFLICT (version) DO NOTHING`,
        {
          replacements: {
            version: migration.version,
            name: migration.name,
            env: config.env.mode,
            ms: elapsed,
          },
        },
      );
      executed += 1;
      console.log(`[DONE] ${migration.version} (${elapsed}ms)`);
    }

    console.log(`\nMigration run complete. Newly recorded migrations: ${executed}.`);
    await sequelize.close();
    process.exit(0);
  } catch (err) {
    console.error('[MIGRATION ERROR]', err?.message || err);
    await sequelize.close().catch(() => {});
    process.exit(1);
  }
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isMainModule) {
  runCli();
}
