import sequelize from '../config/db.js';

// Non-destructive companion for deployed databases. sequelize.sync() creates
// these fields on a fresh DB but does not add them to an existing one.
async function run() {
  try {
    await sequelize.authenticate();
    await sequelize.transaction(async (t) => {
      await sequelize.query(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS payment_status VARCHAR(32) NOT NULL DEFAULT 'UNPAID'`, { transaction: t });
      await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS bill_id INTEGER`, { transaction: t });
      await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS item_sale_id INTEGER`, { transaction: t });
      await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS sales_effect VARCHAR(32)`, { transaction: t });
      await sequelize.query(`CREATE TABLE IF NOT EXISTS bill_allocations (
        id SERIAL PRIMARY KEY,
        bill_id INTEGER NOT NULL,
        item_sale_id INTEGER NOT NULL,
        item_type VARCHAR(32) NOT NULL,
        fk_id INTEGER NOT NULL,
        sku VARCHAR(255),
        variant_id VARCHAR(255),
        quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
        status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','RELEASED')),
        consumed_at TIMESTAMP WITH TIME ZONE,
        released_at TIMESTAMP WITH TIME ZONE,
        created_by INTEGER,
        updated_by INTEGER,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      )`, { transaction: t });
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_bill_allocations_inventory_status ON bill_allocations (item_type, fk_id, status)`, { transaction: t });
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_bill_allocations_bill_status ON bill_allocations (bill_id, status)`, { transaction: t });
      await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_allocation_active_line ON bill_allocations (item_sale_id) WHERE status = 'ACTIVE'`, { transaction: t });
      await sequelize.query(`CREATE TABLE IF NOT EXISTS idempotency_keys (
        id SERIAL PRIMARY KEY,
        operation VARCHAR(128) NOT NULL,
        idempotency_key VARCHAR(255) NOT NULL,
        request_hash VARCHAR(64) NOT NULL,
        bill_id INTEGER,
        status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_idempotency_operation_key UNIQUE (operation, idempotency_key)
      )`, { transaction: t });
      await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_sale_line ON stock_records (item_sale_id, sales_effect) WHERE source = 'SALES' AND movement_type = 'OUT' AND sales_effect = 'ORIGINAL'`, { transaction: t });
    });
    console.log('Billing lifecycle schema is ready');
  } catch (error) {
    console.error('Billing lifecycle schema migration failed:', error.message);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
}

run();
