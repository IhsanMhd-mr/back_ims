import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

export const ConversionRecord = sequelize.define(
  'ConversionRecord',
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    conversion_ref: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
      // Example: CONV-202501-001
    },
    template_id: {
      type: DataTypes.INTEGER,
      allowNull: true, // null if manual conversion
    },
    template_name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    template_version: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    // Snapshot of inputs used (JSON)
    inputs: {
      type: DataTypes.JSON,
      allowNull: false,
      // [{ sku, qty, unit, fk_id, item_type }, ...]
    },
    // Snapshot of outputs produced (JSON)
    outputs: {
      type: DataTypes.JSON,
      allowNull: false,
      // [{ sku, qty, unit, fk_id, item_type }, ...]
    },
    // Total cost of materials consumed (4-dp precision matching stock_records.cost)
    total_input_cost: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: true,
      defaultValue: 0,
    },
    notes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    production_metadata: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    template_snapshot: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    requested_output_qty: {
      type: DataTypes.DECIMAL(18, 4),
      allowNull: true,
    },
    scale_factor: {
      type: DataTypes.DECIMAL(18, 6),
      allowNull: true,
    },
    submission_idempotency_key: {
      type: DataTypes.STRING(255),
      allowNull: true,
    },
    submitted_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    approved_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    approved_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    approval_remarks: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    rejected_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    rejected_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    rejection_reason: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    executed_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    executed_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    status_history: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: [],
    },
    status: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: 'COMPLETED',
      validate: {
        isIn: [['PENDING', 'COMPLETED', 'REJECTED', 'ROLLED_BACK']],
      },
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
  },
  {
    tableName: 'conversion_records',
    timestamps: true,
    paranoid: true,
  }
);

export default ConversionRecord;
