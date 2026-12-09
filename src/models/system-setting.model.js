import { DataTypes } from 'sequelize';
import sequelize from '../config/db.js';

export const SystemSetting = sequelize.define(
  'SystemSetting',
  {
    setting_key: {
      type: DataTypes.STRING(64),
      primaryKey: true,
    },
    value: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: {},
    },
    updated_by: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
  },
  {
    tableName: 'system_settings',
    underscored: true,
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    paranoid: false,
  },
);

export default SystemSetting;
