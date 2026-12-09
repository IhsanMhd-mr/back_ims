import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

export const SalesRefundEvent = sequelize.define(
  'SalesRefundEvent',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    sales_refund_id: { type: DataTypes.INTEGER, allowNull: false },
    sales_refund_line_id: { type: DataTypes.INTEGER, allowNull: true },
    event_type: {
      type: DataTypes.STRING(40),
      allowNull: false,
      validate: {
        isIn: [['REQUESTED', 'APPROVED', 'REJECTED', 'FINANCIAL_SETTLED', 'GOODS_RECEIVED', 'GOODS_INSPECTED', 'STOCK_RESTORED']],
      },
    },
    qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: true,
      get() { const v = this.getDataValue('qty'); return v == null ? null : Number(v); },
    },
    amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: true,
      get() { const v = this.getDataValue('amount'); return v == null ? null : Number(v); },
    },
    actor_id: { type: DataTypes.INTEGER, allowNull: false },
    idempotency_key: { type: DataTypes.STRING(255), allowNull: true, unique: true },
    metadata: { type: DataTypes.JSONB, allowNull: true },
  },
  {
    tableName: 'sales_refund_events',
    underscored: true,
    timestamps: true,
    updatedAt: false,
    paranoid: false,
  },
);

export default SalesRefundEvent;
