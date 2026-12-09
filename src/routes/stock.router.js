import express from 'express';
import StockController from '../controllers/stock.controller.js';
import StockValueController from '../controllers/stockValue.controller.js';
import StockSummaryController from '../controllers/stockSummary.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/getAll', StockController.getAll);
router.get('/statuses', StockController.statuses);
router.get('/skus', StockController.skus);
router.get('/period', StockController.getByPeriod);
router.get('/get/:id', StockController.getById);
router.get('/search', StockController.search);
router.get('/movements', StockController.getAll);
router.get('/summary', StockController.summary);
router.get('/milestone/:year/:month', StockController.getMilestone);
router.get('/last_three_months', StockController.lastThreeMonths);
router.get('/monthly-summaries', StockSummaryController.list);
router.get('/monthly-summaries/:year/:month', StockSummaryController.list);
router.get('/monthly-summary/sku/:sku', StockSummaryController.getBySku);
router.get('/monthly-summary/all-skus', StockSummaryController.getStackedAllSkus);
router.get('/monthly-summaries/:id', StockSummaryController.getById);
router.get('/item-monthly-summary', StockSummaryController.list);
router.get('/current-values', StockValueController.list);
router.get('/current-values/:item_type/:fk_id', StockValueController.getByItem);
router.get('/getSKUlist', StockController.getSKUlist);
router.get('/skuListForSummary', StockController.getSKUlistForSummary);
router.get('/variantsByGroupedSku', StockController.getVariantsByGroupedSKU);
router.get('/summary/specific-month', StockSummaryController.getSpecificMonthSummary);
router.get('/summary/cumulative-month', StockSummaryController.getCumulativeMonthSummary);

router.post('/current-values/refresh', StockValueController.refresh);

router.post('/opening', requireMinRole(ROLES.ADMIN), StockController.createOpeningStock);
router.post('/add', requireMinRole(ROLES.ADMIN), StockController.create);
router.post('/bulk', requireMinRole(ROLES.ADMIN), StockController.bulkCreate);
router.post('/adjust', requireMinRole(ROLES.ADMIN), StockController.adjust);
router.post('/convert', requireMinRole(ROLES.ADMIN), StockController.convert);
router.post('/sell', requireMinRole(ROLES.ADMIN), StockController.sell);
router.post('/milestone', requireMinRole(ROLES.ADMIN), StockController.createMilestone);
router.post('/monthly-summaries', requireMinRole(ROLES.ADMIN), StockSummaryController.create);
router.post('/monthly-summaries/generate-from-last-month', requireMinRole(ROLES.ADMIN), StockSummaryController.generateFromLastMonth);
router.post('/monthly-summaries/trigger-cron', requireMinRole(ROLES.ADMIN), StockSummaryController.triggerCronJob);
router.post('/current-values/upsert', requireMinRole(ROLES.ADMIN), StockValueController.upsert);
router.patch('/status/:id/:params', requireMinRole(ROLES.ADMIN), StockController.statusUpdate);
router.patch('/remove/:id', requireMinRole(ROLES.ADMIN), StockController.remove);

// Raw ledger edits and hard deletes are restricted to SUPER_ADMIN.
router.put('/put/:id', requireMinRole(ROLES.SUPER_ADMIN), StockController.update);
router.delete('/admin_delete/:id', requireMinRole(ROLES.SUPER_ADMIN), StockController.adminDelete);

export default router;
