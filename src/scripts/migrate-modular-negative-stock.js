import sequelize from '../config/db.js';

/**
 * Safe, non-destructive, reversible schema migration for:
 * 1. stock_batch_allocations (Inventory Core FIFO + unmatched outbound tracking)
 * 2. idempotency_keys generic module columns (reference_type, reference_id, response_snapshot)
 * 3. conversion_records optional production_metadata JSONB column
 *
 * Usage:
 *   node src/scripts/migrate-modular-negative-stock.js up
 *   node src/scripts/migrate-modular-negative-stock.js down
 */
const direction = (process.argv[2] || 'up').toLowerCase();

async function up() {
  await sequelize.transaction(async (t) => {
    await sequelize.query(
      `CREATE TABLE IF NOT EXISTS stock_batch_allocations (
        id SERIAL PRIMARY KEY,
        outbound_stock_record_id INTEGER NOT NULL,
        source_batch_id INTEGER NULL,
        item_type VARCHAR(32) NOT NULL CHECK (item_type IN ('PRODUCT', 'MATERIAL')),
        fk_id INTEGER NOT NULL,
        allocated_qty NUMERIC(18, 4) NOT NULL CHECK (allocated_qty > 0),
        unit_cost NUMERIC(18, 4) DEFAULT 0,
        allocation_type VARCHAR(32) NOT NULL DEFAULT 'FIFO_BATCH'
          CHECK (allocation_type IN ('FIFO_BATCH', 'EXPLICIT_BATCH', 'UNMATCHED')),
        status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE'
          CHECK (status IN ('ACTIVE', 'REVERSED')),
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      )`,
      { transaction: t },
    );
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS idx_sba_outbound_record ON stock_batch_allocations (outbound_stock_record_id)`,
      { transaction: t },
    );
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS idx_sba_source_batch_status ON stock_batch_allocations (source_batch_id, status)`,
      { transaction: t },
    );
    await sequelize.query(
      `CREATE INDEX IF NOT EXISTS idx_sba_identity_status ON stock_batch_allocations (item_type, fk_id, status)`,
      { transaction: t },
    );

    await sequelize.query(
      `ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS reference_type VARCHAR(64)`,
      { transaction: t },
    );
    await sequelize.query(
      `ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS reference_id VARCHAR(128)`,
      { transaction: t },
    );
    await sequelize.query(
      `ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS response_snapshot JSONB`,
      { transaction: t },
    );

    // Only alter conversion_records if the optional stock-conversion table exists
    const [convTable] = await sequelize.query(
      `SELECT to_regclass('public.conversion_records') AS reg`,
      { type: sequelize.QueryTypes.SELECT, transaction: t },
    );
    if (convTable?.reg) {
      await sequelize.query(
        `ALTER TABLE conversion_records ADD COLUMN IF NOT EXISTS production_metadata JSONB`,
        { transaction: t },
      );
    }
  });
  console.log('[Migration] migrate-modular-negative-stock UP completed successfully.');
}

async function down() {
  await sequelize.transaction(async (t) => {
    const [convTable] = await sequelize.query(
      `SELECT to_regclass('public.conversion_records') AS reg`,
      { type: sequelize.QueryTypes.SELECT, transaction: t },
    );
    if (convTable?.reg) {
      await sequelize.query(
        `ALTER TABLE conversion_records DROP COLUMN IF EXISTS production_metadata`,
        { transaction: t },
      );
    }
    await sequelize.query(`ALTER TABLE idempotency_keys DROP COLUMN IF EXISTS response_snapshot`, { transaction: t });
    await sequelize.query(`ALTER TABLE idempotency_keys DROP COLUMN IF EXISTS reference_id`, { transaction: t });
    await sequelize.query(`ALTER TABLE idempotency_keys DROP COLUMN IF EXISTS reference_type`, { transaction: t });
    await sequelize.query(`DROP TABLE IF EXISTS stock_batch_allocations`, { transaction: t });
  });
  console.log('[Migration] migrate-modular-negative-stock DOWN completed successfully.');
}

try {
  await sequelize.authenticate();
  if (direction === 'down') {
    await down();
  } else {
    await up();
  }
} catch (error) {
  console.error('[Migration] Failed:', error.message || error);
  process.exitCode = 1;
} finally {
  await sequelize.close();
}
