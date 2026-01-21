import sequelize from '../config/db.js';
import { DataTypes } from 'sequelize';

export const Session = sequelize.define(
  'Session',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    user_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: {
        model: 'user',
        key: 'id',
      },
    },
    session_id: {
      type: DataTypes.UUID,
      allowNull: false,
      unique: true,
    },
    device_info: {
      type: DataTypes.JSONB,
      allowNull: true,
      comment: 'Browser, OS, IP address',
    },
    is_active: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true,
    },
    last_activity: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    expires_at: {
      type: DataTypes.DATE,
      allowNull: false,
    },
  },
  {
    tableName: 'session',
    underscored: true,
    timestamps: true,
    paranoid: false,
    indexes: [
      {
        fields: ['user_id'],
      },
      {
        fields: ['session_id'],
        unique: true,
      },
      {
        fields: ['is_active'],
      },
    ],
  }
);

export default Session;
