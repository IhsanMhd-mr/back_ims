import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

export const SalesRefundLine = sequelize.define(
  'SalesRefundLine',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    sales_refund_id: { type: DataTypes.INTEGER, allowNull: false },
    item_sale_id: { type: DataTypes.INTEGER, allowNull: false },
    product_id: { type: DataTypes.INTEGER, allowNull: false },
    sku: { type: DataTypes.STRING, allowNull: true },
    variant_no: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    variant_id: { type: DataTypes.STRING, allowNull: true },
    product_name: { type: DataTypes.STRING, allowNull: false },
    unit: { type: DataTypes.STRING(64), allowNull: true },
    sold_qty_snapshot: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      get() { const v = this.getDataValue('sold_qty_snapshot'); return v == null ? v : Number(v); },
    },
    prior_refunded_qty_snapshot: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('prior_refunded_qty_snapshot'); return v == null ? 0 : Number(v); },
    },
    refund_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      get() { const v = this.getDataValue('refund_qty'); return v == null ? v : Number(v); },
    },
    unit_price_snapshot: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      get() { const v = this.getDataValue('unit_price_snapshot'); return v == null ? v : Number(v); },
    },
    line_refund_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      get() { const v = this.getDataValue('line_refund_amount'); return v == null ? v : Number(v); },
    },
    received_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('received_qty'); return v == null ? 0 : Number(v); },
    },
    accepted_restock_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('accepted_restock_qty'); return v == null ? 0 : Number(v); },
    },
    damaged_rejected_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('damaged_rejected_qty'); return v == null ? 0 : Number(v); },
    },
    stock_restored_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('stock_restored_qty'); return v == null ? 0 : Number(v); },
    },
    restock_unit_cost: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('restock_unit_cost'); return v == null ? 0 : Number(v); },
    },
  },
  {
    tableName: 'sales_refund_lines',
    underscored: true,
    timestamps: true,
    paranoid: false,
  },
);

export default SalesRefundLine;
