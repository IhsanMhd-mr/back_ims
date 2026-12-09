import sequelize from "../config/db.js";
import { DataTypes } from "sequelize";

export const Bill = sequelize.define(
  "Bill",
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    bill_number: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
    },
    customer_name: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    date: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    total_amount: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    // Bill-level subtotal before applying bill-level discounts
    subtotal: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      defaultValue: 0,
    },
    // Bill-level discount percentage (0-100)
    discount_percent: {
      type: DataTypes.DECIMAL(5, 2),
      allowNull: true,
      defaultValue: 0,
    },
    // (removed) Bill-level flat discount amount - using percentage only
    status: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "PENDING",
    },
    // Sale-state and payment-state intentionally remain separate.  Creating
    // or approving a bill never implies that payment was collected.
    payment_status: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'UNPAID',
      validate: { isIn: [['UNPAID', 'PARTIALLY_PAID', 'PAID']] },
    },
    customer_id: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    seller_id: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    created_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    updated_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    deleted_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    // Rejection attribution retained (no generic/bill audit table exists; approval actor lives on stock_records.createdBy).
    rejected_by: { type: DataTypes.INTEGER, allowNull: true },
    rejected_at: { type: DataTypes.DATE, allowNull: true },
  },
  {
    tableName: "bills",
    underscored: true,
    timestamps: true,
    paranoid: true,
  }
);

