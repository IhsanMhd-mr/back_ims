import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

export const SalesRefund = sequelize.define(
  'SalesRefund',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    refund_number: { type: DataTypes.STRING, allowNull: false, unique: true },
    bill_id: { type: DataTypes.INTEGER, allowNull: false },
    bill_number: { type: DataTypes.STRING, allowNull: false },
    refund_mode: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'STANDARD',
      validate: { isIn: [['STANDARD', 'QUICK']] },
    },
    status: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'PENDING',
      validate: { isIn: [['PENDING', 'APPROVED', 'REJECTED', 'COMPLETED']] },
    },
    approval_status: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'REQUESTED',
      validate: { isIn: [['REQUESTED', 'APPROVED', 'REJECTED']] },
    },
    financial_status: {
      type: DataTypes.STRING(32),
      allowNull: false,
      defaultValue: 'PENDING_APPROVAL',
      validate: { isIn: [['PENDING_APPROVAL', 'AWAITING_SETTLEMENT', 'PARTIALLY_SETTLED', 'SETTLED', 'CANCELLED']] },
    },
    physical_status: {
      type: DataTypes.STRING(40),
      allowNull: false,
      defaultValue: 'AWAITING_RECEIPT',
      validate: {
        isIn: [['NOT_REQUIRED', 'AWAITING_RECEIPT', 'PARTIALLY_RECEIVED', 'RECEIVED_PENDING_INSPECTION', 'PARTIALLY_INSPECTED', 'COMPLETED', 'CANCELLED']],
      },
    },
    return_expected: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    refund_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      get() { const v = this.getDataValue('refund_amount'); return v == null ? v : Number(v); },
    },
    settled_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
      get() { const v = this.getDataValue('settled_amount'); return v == null ? 0 : Number(v); },
    },
    reason: { type: DataTypes.TEXT, allowNull: true },
    remarks: { type: DataTypes.TEXT, allowNull: true },
    approval_remarks: { type: DataTypes.TEXT, allowNull: true },
    rejection_reason: { type: DataTypes.TEXT, allowNull: true },
    requested_by: { type: DataTypes.INTEGER, allowNull: true },
    requested_by_name: { type: DataTypes.STRING(255), allowNull: true },
    requested_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    approved_by: { type: DataTypes.INTEGER, allowNull: true },
    authorized_by_name: { type: DataTypes.STRING(255), allowNull: true },
    approved_at: { type: DataTypes.DATE, allowNull: true },
    rejected_by: { type: DataTypes.INTEGER, allowNull: true },
    rejected_at: { type: DataTypes.DATE, allowNull: true },
    settled_by: { type: DataTypes.INTEGER, allowNull: true },
    settled_at: { type: DataTypes.DATE, allowNull: true },
    request_idempotency_key: { type: DataTypes.STRING(255), allowNull: true, unique: true },
  },
  {
    tableName: 'sales_refunds',
    underscored: true,
    timestamps: true,
    paranoid: false,
  },
);

export default SalesRefund;
