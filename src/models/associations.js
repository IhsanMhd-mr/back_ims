import { Bill } from './bill.model.js';
import { ItemSale } from './item-sale.model.js';
import { ConversionTemplate } from './conversion-template.model.js';
import { ConversionRecord } from './conversion-record.model.js';
import { BillAllocation } from './bill-allocation.model.js';
import { InventoryTransactionHistory } from './inventory-transaction.model.js';
import { InventoryTransactionLine } from './inventory-transaction-line.model.js';

// Setup associations
Bill.hasMany(ItemSale, { foreignKey: 'bill_id', as: 'items', onDelete: 'CASCADE', hooks: true });
ItemSale.belongsTo(Bill, { foreignKey: 'bill_id', as: 'bill' });
Bill.hasMany(BillAllocation, { foreignKey: 'bill_id', as: 'allocations' });
BillAllocation.belongsTo(Bill, { foreignKey: 'bill_id', as: 'bill' });
ItemSale.hasMany(BillAllocation, { foreignKey: 'item_sale_id', as: 'allocations' });
BillAllocation.belongsTo(ItemSale, { foreignKey: 'item_sale_id', as: 'item' });
InventoryTransactionHistory.hasMany(InventoryTransactionLine, { foreignKey: 'inventory_transaction_id', as: 'lines' });
InventoryTransactionLine.belongsTo(InventoryTransactionHistory, { foreignKey: 'inventory_transaction_id', as: 'transaction' });

ConversionRecord.belongsTo(ConversionTemplate, { foreignKey: 'template_id', as: 'template' });
ConversionTemplate.hasMany(ConversionRecord, { foreignKey: 'template_id', as: 'records' });

export default function initAssociations() {
  // This file runs on import to ensure associations exist.
  return { Bill, ItemSale, BillAllocation, InventoryTransactionHistory, InventoryTransactionLine, ConversionTemplate, ConversionRecord };
}
