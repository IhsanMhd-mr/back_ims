import sequelize from '../config/db.js';

async function ensureSourceBatchId() {
  try {
    // Nullable FK-like reference: for OUT rows created by FIFO consumption
    // (conversion/production), points at the specific IN batch row the
    // quantity was drawn from. See stock.model.js's field comment and
    // services/stockMovement.service.js for how it's used to compute a
    // batch's remaining quantity without mutating the original row (the D2/D3
    // fix — see docs/KNOWN_ISSUES.md).
    await sequelize.query(`ALTER TABLE stock_records ADD COLUMN IF NOT EXISTS source_batch_id INTEGER;`);
    await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_stock_source_batch_id ON stock_records (source_batch_id);`);
    console.log('Ensured stock_records.source_batch_id exists');
    process.exit(0);
  } catch (err) {
    console.error('Failed to add source_batch_id to stock_records:', err.message || err);
    process.exit(1);
  }
}

ensureSourceBatchId();
