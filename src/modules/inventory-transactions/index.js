import inventoryTransactionRouter from '../../routes/inventory-transaction.router.js';
import { InventoryTransactionHistory } from '../../models/inventory-transaction.model.js';
import { InventoryTransactionLine } from '../../models/inventory-transaction-line.model.js';

let associationsInitialized = false;

export const inventoryTransactionsModule = {
  name: 'inventory-transactions',
  foundational: false,
  dependsOn: ['catalog', 'inventory-core', 'partners'],

  async initialize() {
    if (!associationsInitialized) {
      if (!InventoryTransactionHistory.associations?.lines) {
        InventoryTransactionHistory.hasMany(InventoryTransactionLine, {
          foreignKey: 'inventory_transaction_id',
          as: 'lines',
        });
      }
      if (!InventoryTransactionLine.associations?.transaction) {
        InventoryTransactionLine.belongsTo(InventoryTransactionHistory, {
          foreignKey: 'inventory_transaction_id',
          as: 'transaction',
        });
      }
      associationsInitialized = true;
    }
    return {};
  },

  registerRoutes(app) {
    app.use('/inventory-transaction', inventoryTransactionRouter);
  },
};

export default inventoryTransactionsModule;
