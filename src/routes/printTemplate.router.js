import express from 'express';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';
import PrintSettingsController from '../controllers/printSettings.controller.js';

const printTemplateRouter = express.Router();

printTemplateRouter.use(authMiddleware);

printTemplateRouter.get('/config', PrintSettingsController.getConfig);
printTemplateRouter.put('/config/company', requireMinRole(ROLES.ADMIN), PrintSettingsController.saveCompanyInfo);
printTemplateRouter.put('/config/print', requireMinRole(ROLES.ADMIN), PrintSettingsController.savePrintSettings);
printTemplateRouter.post('/config/reset', requireMinRole(ROLES.ADMIN), PrintSettingsController.resetConfig);

export default printTemplateRouter;
