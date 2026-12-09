import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

// Normalized line records provide stable inventory identity, physical-count
// snapshots, and a durable parent for ledger-lineage. The legacy JSON field on
// InventoryTransactionHistory remains readable during migration.
export const InventoryTransactionLine = sequelize.define('InventoryTransactionLine', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  inventory_transaction_id: { type: DataTypes.INTEGER, allowNull: false },
  line_number: { type: DataTypes.INTEGER, allowNull: false },
  item_type: { type: DataTypes.STRING, allowNull: false, validate: { isIn: [['PRODUCT', 'MATERIAL']] } },
  fk_id: { type: DataTypes.INTEGER, allowNull: false },
  sku: { type: DataTypes.STRING, allowNull: false },
  variant_id: { type: DataTypes.STRING, allowNull: true },
  item_name: { type: DataTypes.STRING, allowNull: true },
  quantity: { type: DataTypes.DECIMAL(18, 4), allowNull: true },
  unit: { type: DataTypes.STRING, allowNull: true },
  reason: { type: DataTypes.STRING, allowNull: true },
  line_data: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
  counted_quantity: { type: DataTypes.DECIMAL(18, 4), allowNull: true },
  system_owned_snapshot: { type: DataTypes.DECIMAL(18, 4), allowNull: true },
  reserved_snapshot: { type: DataTypes.DECIMAL(18, 4), allowNull: true },
  counted_at: { type: DataTypes.DATE, allowNull: true },
  inventory_snapshot_token: { type: DataTypes.BIGINT, allowNull: true },
}, {
  tableName: 'inventory_transaction_lines',
  underscored: true,
  timestamps: true,
  indexes: [
    { unique: true, fields: ['inventory_transaction_id', 'line_number'], name: 'uq_inventory_transaction_line_number' },
    { fields: ['item_type', 'fk_id'], name: 'idx_inventory_transaction_line_identity' },
  ],
});

export default InventoryTransactionLine;
