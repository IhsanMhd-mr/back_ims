import express from 'express';
import StockCurrentController from '../controllers/stockCurrent.controller.js';
import { authMiddleware } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.post('/process-bulk-summary', StockCurrentController.initiateBulkSummaryProcessing);
router.get('/process-bulk-summary', StockCurrentController.getAllCurrentValues);
router.get('/current-values', StockCurrentController.getAllCurrentValues);

export default router;
