import { Bill } from './bill.model.js';
import { ItemSale } from './item-sale.model.js';
import { BillAllocation } from './bill-allocation.model.js';
import { InventoryTransactionHistory } from './inventory-transaction.model.js';
import { InventoryTransactionLine } from './inventory-transaction-line.model.js';

// Core model associations for standalone scripts.
// Note: Optional modules (such as stock-conversion) register their own
// model associations inside their module initialize() lifecycle so removing
// an optional module never breaks unrelated modules or bootstrap.
if (!Bill.associations?.items) {
  Bill.hasMany(ItemSale, { foreignKey: 'bill_id', as: 'items', onDelete: 'CASCADE', hooks: true });
}
if (!ItemSale.associations?.bill) {
  ItemSale.belongsTo(Bill, { foreignKey: 'bill_id', as: 'bill' });
}
if (!Bill.associations?.allocations) {
  Bill.hasMany(BillAllocation, { foreignKey: 'bill_id', as: 'allocations' });
}
if (!BillAllocation.associations?.bill) {
  BillAllocation.belongsTo(Bill, { foreignKey: 'bill_id', as: 'bill' });
}
if (!ItemSale.associations?.allocations) {
  ItemSale.hasMany(BillAllocation, { foreignKey: 'item_sale_id', as: 'allocations' });
}
if (!BillAllocation.associations?.item) {
  BillAllocation.belongsTo(ItemSale, { foreignKey: 'item_sale_id', as: 'item' });
}
if (!InventoryTransactionHistory.associations?.lines) {
  InventoryTransactionHistory.hasMany(InventoryTransactionLine, { foreignKey: 'inventory_transaction_id', as: 'lines' });
}
if (!InventoryTransactionLine.associations?.transaction) {
  InventoryTransactionLine.belongsTo(InventoryTransactionHistory, { foreignKey: 'inventory_transaction_id', as: 'transaction' });
}

export default function initAssociations() {
  return { Bill, ItemSale, BillAllocation, InventoryTransactionHistory, InventoryTransactionLine };
}
