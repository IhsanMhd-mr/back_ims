import sequelize from '../config/db.js';
import { DataTypes } from 'sequelize';

// Stored in the same transaction as the business operation.  A key is only
// reusable for an identical canonical request payload.
export const IdempotencyKey = sequelize.define('IdempotencyKey', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  operation: { type: DataTypes.STRING, allowNull: false },
  idempotency_key: { type: DataTypes.STRING(255), allowNull: false },
  request_hash: { type: DataTypes.STRING(64), allowNull: false },
  bill_id: { type: DataTypes.INTEGER, allowNull: true },
  reference_type: { type: DataTypes.STRING(64), allowNull: true },
  reference_id: { type: DataTypes.STRING(128), allowNull: true },
  response_snapshot: { type: DataTypes.JSON, allowNull: true },
  status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'COMPLETED' },
}, {
  tableName: 'idempotency_keys',
  underscored: true,
  timestamps: true,
  paranoid: false,
  indexes: [
    { unique: true, fields: ['operation', 'idempotency_key'], name: 'uq_idempotency_operation_key' },
  ],
});

export default IdempotencyKey;
