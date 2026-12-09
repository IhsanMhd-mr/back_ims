import sequelize from '../config/db.js';
import { DataTypes } from 'sequelize';

// A reservation is deliberately separate from the stock ledger.  ACTIVE rows
// reduce availability but do not transfer ownership; only bill approval writes
// the SALES/OUT ledger movement.
export const BillAllocation = sequelize.define('BillAllocation', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  bill_id: { type: DataTypes.INTEGER, allowNull: false },
  item_sale_id: { type: DataTypes.INTEGER, allowNull: false },
  item_type: {
    type: DataTypes.STRING,
    allowNull: false,
    validate: { isIn: [['PRODUCT', 'MATERIAL']] },
  },
  fk_id: { type: DataTypes.INTEGER, allowNull: false },
  sku: { type: DataTypes.STRING, allowNull: true },
  variant_id: { type: DataTypes.STRING, allowNull: true },
  quantity: {
    type: DataTypes.DECIMAL(18, 4),
    allowNull: false,
    validate: { min: 0.0001 },
  },
  status: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'ACTIVE',
    validate: { isIn: [['ACTIVE', 'CONSUMED', 'RELEASED']] },
  },
  consumed_at: { type: DataTypes.DATE, allowNull: true },
  released_at: { type: DataTypes.DATE, allowNull: true },
  created_by: { type: DataTypes.INTEGER, allowNull: true },
  updated_by: { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'bill_allocations',
  underscored: true,
  timestamps: true,
  paranoid: false,
  indexes: [
    { fields: ['item_type', 'fk_id', 'status'], name: 'idx_bill_allocations_inventory_status' },
    { fields: ['bill_id', 'status'], name: 'idx_bill_allocations_bill_status' },
  ],
});

export default BillAllocation;
