import sequelize from '../../config/db.js';
import saleRouter from '../../routes/sale.router.js';
import billRouter from '../../routes/bill.router.js';
import salesRefundRouter from '../../routes/sales-refund.router.js';
import { Bill } from '../../models/bill.model.js';
import { ItemSale } from '../../models/item-sale.model.js';
import { BillAllocation } from '../../models/bill-allocation.model.js';
import BillLifecycleService from '../../services/billLifecycle.service.js';
import { roundQty } from '../../core/precision.js';

let associationsInitialized = false;

export const salesBillingModule = {
  name: 'sales-billing',
  foundational: false,
  dependsOn: ['catalog', 'inventory-core', 'partners'],

  async initialize(context) {
    if (!associationsInitialized) {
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
      associationsInitialized = true;
    }

    // Register active BillAllocation reservation provider with Inventory Core
    const inventoryCore = context.getService('inventory-core');
    if (inventoryCore?.registerReservationProvider) {
      inventoryCore.registerReservationProvider(async (productIds, { transaction } = {}) => {
        const map = new Map();
        if (!productIds?.length) return map;
        const rows = await sequelize.query(
          `SELECT fk_id, COALESCE(SUM(quantity), 0) AS reserved
           FROM bill_allocations
           WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND fk_id IN (:ids)
           GROUP BY fk_id`,
          { replacements: { ids: productIds }, type: sequelize.QueryTypes.SELECT, transaction },
        );
        rows.forEach((r) => map.set(Number(r.fk_id), roundQty(r.reserved)));
        return map;
      });
    }

    return BillLifecycleService;
  },

  registerRoutes(app) {
    app.use('/sales', saleRouter);
    app.use('/bills', billRouter);
    app.use('/sales-refunds', salesRefundRouter);
  },
};

export default salesBillingModule;
