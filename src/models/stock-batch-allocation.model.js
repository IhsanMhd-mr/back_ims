import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

/**
 * Tracks exact receipt-batch allocations and unmatched outbound portions for
 * outbound stock_records rows.
 *
 * Rules:
 * - An individual GRN/receipt batch (source_batch_id) can never be allocated
 *   below 0 remaining quantity.
 * - When aggregate inventory goes negative (outbound qty exceeds available
 *   receipt batches), the excess is recorded explicitly with
 *   source_batch_id = null and allocation_type = 'UNMATCHED'.
 * - Later GRNs start with their full received quantity intact because prior
 *   UNMATCHED rows are not retroactively bound to future batches.
 */
export const StockBatchAllocation = sequelize.define(
  'StockBatchAllocation',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    outbound_stock_record_id: { type: DataTypes.INTEGER, allowNull: false },
    source_batch_id: { type: DataTypes.INTEGER, allowNull: true },
    item_type: {
      type: DataTypes.STRING(32),
      allowNull: false,
      validate: { isIn: [['PRODUCT', 'MATERIAL']] },
    },
    fk_id: { type: DataTypes.INTEGER, allowNull: false },
    allocated_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      validate: { min: 0.0001 },
    },
    unit_cost: { type: DataTypes.DECIMAL(18, 4), allowNull: true, defaultValue: 0 },
    allocation_type: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'FIFO_BATCH',
      validate: { isIn: [['FIFO_BATCH', 'EXPLICIT_BATCH', 'UNMATCHED']] },
    },
    status: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'ACTIVE',
      validate: { isIn: [['ACTIVE', 'REVERSED']] },
    },
  },
  {
    tableName: 'stock_batch_allocations',
    underscored: true,
    timestamps: true,
    paranoid: false,
    indexes: [
      { fields: ['outbound_stock_record_id'], name: 'idx_sba_outbound_record' },
      { fields: ['source_batch_id', 'status'], name: 'idx_sba_source_batch_status' },
      { fields: ['item_type', 'fk_id', 'status'], name: 'idx_sba_identity_status' },
    ],
  },
);

export default StockBatchAllocation;
