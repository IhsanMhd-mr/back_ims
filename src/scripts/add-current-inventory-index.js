import sequelize from '../config/db.js';

// Supports the authoritative Product-owned aggregate without changing any
// inventory data.  Safe to run repeatedly in development and deployment.
try {
  await sequelize.query(`
    CREATE INDEX IF NOT EXISTS idx_stock_active_product_inventory
    ON stock_records (fk_id)
    WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND "deletedAt" IS NULL
  `);
  console.log('Current inventory index is ready');
} finally {
  await sequelize.close();
}
