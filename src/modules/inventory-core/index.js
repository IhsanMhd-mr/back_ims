import stockRouter from '../../routes/stock.router.js';
import stockCurrentRouter from '../../routes/stockCurrent.routes.js';
import currentInventoryRouter from '../../routes/currentInventory.router.js';
import InventoryCoreService from './inventoryCore.service.js';
import { consumeFIFO, produceStock } from '../../services/stockMovement.service.js';
import { lockAndValidateInventoryMovements } from '../../services/productInventory.service.js';
import { Stock } from '../../models/stock.model.js';
import { StockBatchAllocation } from '../../models/stock-batch-allocation.model.js';

let associationsInitialized = false;

export const inventoryCoreModule = {
  name: 'inventory-core',
  foundational: true,
  dependsOn: ['catalog'],

  async initialize() {
    if (!associationsInitialized) {
      Stock.hasMany(StockBatchAllocation, {
        foreignKey: 'outbound_stock_record_id',
        as: 'batchAllocations',
      });
      StockBatchAllocation.belongsTo(Stock, {
        foreignKey: 'outbound_stock_record_id',
        as: 'outboundMovement',
      });
      StockBatchAllocation.belongsTo(Stock, {
        foreignKey: 'source_batch_id',
        as: 'sourceBatch',
      });
      associationsInitialized = true;
    }

    return {
      ...InventoryCoreService,
      lockAndValidateMovements: (movements, transaction) =>
        lockAndValidateInventoryMovements(movements, transaction),
      consumeFIFO,
      produceStock,
    };
  },

  registerRoutes(app) {
    app.use('/stock', stockRouter);
    app.use('/stock-current', stockCurrentRouter);
    app.use('/inventory', currentInventoryRouter);
  },
};

export default inventoryCoreModule;
