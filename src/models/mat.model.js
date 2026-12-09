import sequelize from "../config/db.js"
import { DataTypes } from "sequelize";

export const Material = sequelize.define(
    "Material", //Raw materials
    {
        id: {
            type: DataTypes.INTEGER,
            autoIncrement: true,
            primaryKey: true,
        },
        sku: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        variant_no: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
            validate: {
                isInt: true,
                min: 0,
            },
        },
        variant_id: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
        },
        name: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        description: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        cost: {
            type: DataTypes.DECIMAL(12, 2),
            allowNull: false,
            defaultValue: 0
        },
        mrp: {
            type: DataTypes.DECIMAL(12, 2),
            allowNull: true,
            defaultValue: null
        },
        date: {
            type: DataTypes.DATEONLY,
            allowNull: true
        },
        quantity: {
            type: DataTypes.DECIMAL(18, 4),
            allowNull: true,
            defaultValue: null,
            get() {
                const raw = this.getDataValue('quantity');
                return raw === null || raw === undefined ? null : Number(raw);
            },
        },
        unit: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        tags: {
            type: DataTypes.STRING,
            allowNull: true
        },
        memo_unit: {
            type: DataTypes.STRING(100),
            allowNull: true,
            defaultValue: null
        },
        memo_capacity: {
            type: DataTypes.STRING(120),
            allowNull: true,
            defaultValue: null
        },
        status: {
            type: DataTypes.STRING,
            allowNull: false,
            defaultValue: 'ACTIVE',
            validate: {
                isIn: [['ACTIVE', 'INACTIVE', 'DELETED', 'PENDING']]
            }
        },
        createdBy: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        updatedBy: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        deletedBy: {
            type: DataTypes.INTEGER,
            allowNull: true
        }

    },
    {
        tableName: "material",
        underscored: true,
        timestamps: true,
        paranoid: true, // enables soft-deletes via deletedAt
        indexes: [
            {
                unique: true,
                fields: ["variant_id"]
            },
            {
                unique: true,
                fields: ["sku", "variant_no"],
                name: "idx_material_sku_variant_no"
            }
        ]
    }
);

