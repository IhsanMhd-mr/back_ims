import express from 'express';
import { authMiddleware, requireMinRole, ROLES } from '../../middlewares/auth.middleware.js';

const sendError = (res, err) =>
  res.status(err.status || 500).json({
    success: false,
    ...(err.code && { code: err.code }),
    message: err.message || 'Conversion operation failed',
    ...(err.details && { details: err.details }),
  });

export function createConversionRouter(conversionService) {
  const router = express.Router();
  router.use(authMiddleware);

  // ===========================================================================
  // SIDE A — CONVERSION TEMPLATES (Read: USER+, Write: ADMIN+)
  // ===========================================================================
  router.get('/templates', async (req, res) => {
    try {
      const result = await conversionService.listTemplates({
        page: req.query.page,
        limit: req.query.limit,
        status: req.query.status || 'ACTIVE',
        search: req.query.search || '',
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.get('/templates/:id', async (req, res) => {
    try {
      const result = await conversionService.getTemplateById(req.params.id, {
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/templates', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const result = await conversionService.createTemplate({
        ...req.body,
        created_by: req.user?.id || null,
      });
      return res.status(201).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.put('/templates/:id', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const result = await conversionService.updateTemplate(
        req.params.id,
        req.body || {},
        req.user?.id || null,
      );
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.patch('/templates/:id/status', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const result = await conversionService.setTemplateStatus(
        req.params.id,
        req.body?.status,
        req.user?.id || null,
      );
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.delete('/templates/:id', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const result = await conversionService.deleteTemplate(req.params.id, req.user?.id || null);
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  // ===========================================================================
  // SIDE B — STOCK CHECK, PREVIEW & ROLE-BRANCHED SUBMISSION / EXECUTION
  // ===========================================================================
  router.get('/stock-check', async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.checkStock({
        sku: req.query.sku,
        item_type: req.query.item_type,
        fk_id: req.query.fk_id,
        variant_id: req.query.variant_id,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/preview', async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.previewProduction(req.body || {}, {
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  const handleSubmission = async (req, res) => {
    try {
      const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotency_key || null;
      const result = await conversionService.submitConversion(req.body || {}, {
        idempotencyKey,
        actor: req.user,
        userId: req.user?.id || null,
      });
      const { replayed, ...body } = result;
      return res.status(replayed ? 200 : 201).json({ ...body, replayed: Boolean(replayed) });
    } catch (err) {
      return sendError(res, err);
    }
  };

  router.post('/submit', handleSubmission);
  router.post('/execute', handleSubmission);

  // ===========================================================================
  // SIDE C — ADMIN APPROVAL CENTER (ADMIN / SUPER_ADMIN ONLY)
  // ===========================================================================
  router.get('/pending', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.listPendingConversions({
        page: req.query.page,
        limit: req.query.limit,
        search: req.query.search || '',
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.get('/pending/:id', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.getPendingConversionById(req.params.id, {
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/pending/:id/approve', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotency_key || null;
      const result = await conversionService.approvePendingConversion(req.params.id, req.body || {}, {
        idempotencyKey,
        actor: req.user,
      });
      const { replayed, ...body } = result;
      return res.status(200).json({ ...body, replayed: Boolean(replayed) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/pending/:id/reject', requireMinRole(ROLES.ADMIN), async (req, res) => {
    try {
      const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotency_key || null;
      const result = await conversionService.rejectPendingConversion(req.params.id, req.body || {}, {
        idempotencyKey,
        actor: req.user,
      });
      const { replayed, ...body } = result;
      return res.status(200).json({ ...body, replayed: Boolean(replayed) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  // ===========================================================================
  // SIDE D — ROLE-SCOPED CONVERSION HISTORY
  // ===========================================================================
  router.get('/records', async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.listRecords({
        page: req.query.page,
        limit: req.query.limit,
        status: req.query.status || 'ALL',
        search: req.query.search || '',
        created_by: req.query.created_by,
        date_from: req.query.date_from,
        date_to: req.query.date_to,
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.get('/records/:id', async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.getRecordById(req.params.id, {
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  return router;
}

export function createProductionAliasRouter(conversionService) {
  const router = express.Router();
  router.use(authMiddleware);

  router.get('/templates', async (req, res) => {
    try {
      const result = await conversionService.listTemplates({
        status: 'ACTIVE',
        limit: 200,
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/calculate', async (req, res) => {
    try {
      res.locals.noCache = true;
      if (!Array.isArray(req.body?.production_plan)) {
        return res.status(400).json({ success: false, message: 'production_plan array is required' });
      }
      const result = await conversionService.previewProduction(
        { production_plan: req.body.production_plan },
        { actor: req.user },
      );
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post('/execute', async (req, res) => {
    try {
      if (!Array.isArray(req.body?.production_plan) || req.body.production_plan.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: 'production_plan array is required and cannot be empty' });
      }
      const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotency_key || null;
      const result = await conversionService.submitConversion(req.body || {}, {
        idempotencyKey,
        actor: req.user,
        userId: req.user?.id || null,
      });
      const { replayed, ...body } = result;
      return res.status(replayed ? 200 : 201).json({ ...body, replayed: Boolean(replayed) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.get('/history', async (req, res) => {
    try {
      res.locals.noCache = true;
      const result = await conversionService.listRecords({
        page: req.query.page,
        limit: req.query.limit,
        status: req.query.status || 'COMPLETED',
        date_from: req.query.date_from,
        date_to: req.query.date_to,
        actor: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  return router;
}
