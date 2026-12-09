import sequelize from '../config/db.js';

// Safe, idempotent migration for existing databases. New databases receive
// these fields from Sequelize models; existing environments must run this
// script before the normalized-line phase is enabled.
try {
  await sequelize.authenticate();
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS inventory_transaction_lines (
        id SERIAL PRIMARY KEY,
        inventory_transaction_id INTEGER NOT NULL,
        line_number INTEGER NOT NULL,
        item_type VARCHAR(16) NOT NULL,
        fk_id INTEGER NOT NULL,
        sku VARCHAR(255) NOT NULL,
        variant_id VARCHAR(255),
        item_name VARCHAR(255),
        quantity DECIMAL(18,4),
        unit VARCHAR(64),
        reason VARCHAR(255),
        line_data JSONB NOT NULL DEFAULT '{}'::jsonb,
        counted_quantity DECIMAL(18,4),
        system_owned_snapshot DECIMAL(18,4),
        reserved_snapshot DECIMAL(18,4),
        counted_at TIMESTAMP WITH TIME ZONE,
        inventory_snapshot_token BIGINT,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        UNIQUE (inventory_transaction_id, line_number)
      )`, { transaction });
    await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_inventory_transaction_line_identity ON inventory_transaction_lines (item_type, fk_id)`, { transaction });
    await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS inventory_transaction_id INTEGER`, { transaction });
    await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS inventory_transaction_line_id INTEGER`, { transaction });
    await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_inventory_transaction_line ON stock_records (inventory_transaction_line_id) WHERE inventory_transaction_line_id IS NOT NULL`, { transaction });
    await sequelize.query(`ALTER TABLE inventory_transaction_history ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE`, { transaction });
    await sequelize.query(`ALTER TABLE inventory_transaction_history ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP WITH TIME ZONE`, { transaction });
    await sequelize.query(`ALTER TABLE inventory_transaction_history ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255)`, { transaction });
    await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_transaction_idempotency_key ON inventory_transaction_history (idempotency_key) WHERE idempotency_key IS NOT NULL`, { transaction });
  });
  console.log('Inventory transaction redesign schema is ready.');
} catch (error) {
  console.error('Inventory transaction redesign schema migration failed:', error.message || error);
  process.exitCode = 1;
} finally {
  await sequelize.close();
}
