import { BillRepo } from '../repositories/bill.repository.js';
import BillLifecycleService from '../services/billLifecycle.service.js';
import billStatusConfig from '../constants/billStatus.json' with { type: 'json' };

const BILL_STATUSES = billStatusConfig.billStatuses.map((status) => status.value);
const userIdFrom = (req) => Number(req.user?.id || req.userId || 0) || null;
const lifecycleFailure = (res, error) => res.status(error.status || 500).json({
  success: false,
  message: error.message || 'Billing lifecycle operation failed',
  code: error.code,
  details: error.details,
});

const BillController = {
  // Creates PENDING bill + item snapshots + ACTIVE allocations. No SALES/OUT
  // movement exists until approval transfers ownership.
  create: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const result = await BillLifecycleService.create({ body: req.body || {}, userId: userIdFrom(req), idempotencyKey });
      const bill = result.bill.toJSON ? result.bill.toJSON() : result.bill;
      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        data: { bill, items: bill.items || [] },
        message: result.replayed ? 'Bill creation replayed from idempotency key' : 'Bill created and stock allocated',
      });
    } catch (error) {
      return lifecycleFailure(res, error);
    }
  },

  getAll: async (req, res) => {
    res.locals.noCache = true;
    try {
      const result = await BillRepo.getAll({ page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 50 });
      return res.status(result.success ? 200 : 400).json(result);
    } catch (error) { return lifecycleFailure(res, error); }
  },

  getById: async (req, res) => {
    res.locals.noCache = true;
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const result = await BillRepo.getById(id);
      return res.status(result.success ? 200 : 404).json(result);
    } catch (error) { return lifecycleFailure(res, error); }
  },

  checkAvailability: async (req, res) => {
    res.locals.noCache = true;
    try {
      const result = await BillLifecycleService.checkAvailability({
        body: req.body || {},
        userId: userIdFrom(req),
      });
      return res.status(200).json({ success: true, data: result });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  getByNumber: async (req, res) => {
    try {
      const billNumber = String(req.params.bill_number || '').trim();
      if (!billNumber) return res.status(400).json({ success: false, message: 'bill_number is required' });
      const result = await BillRepo.getByNumber(billNumber);
      return res.status(result.success ? 200 : 404).json(result);
    } catch (error) { return lifecycleFailure(res, error); }
  },

  update: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid bill id' });
      const bill = await BillLifecycleService.edit({ billId: id, body: req.body || {}, userId: userIdFrom(req) });
      return res.status(200).json({ success: true, data: bill, message: 'Pending bill and allocations updated' });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  approve: async (req, res) => {
    try {
      const result = await BillLifecycleService.approve({
        billId: Number(req.params.id),
        userId: userIdFrom(req),
        negativeStockAckToken: req.body?.negative_stock_ack_token || null,
      });
      return res.status(200).json({ success: true, data: result.bill, message: 'Bill completed and stock ownership transferred' });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  cancel: async (req, res) => {
    try {
      const bill = await BillLifecycleService.release({ billId: Number(req.params.id), targetStatus: 'CANCELLED', userId: userIdFrom(req) });
      return res.status(200).json({ success: true, data: bill, message: 'Bill cancelled and allocation released' });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  reject: async (req, res) => {
    try {
      const bill = await BillLifecycleService.release({ billId: Number(req.params.id), targetStatus: 'REJECTED', userId: userIdFrom(req) });
      return res.status(200).json({ success: true, data: bill, message: 'Bill rejected and allocation released' });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  updatePaymentStatus: async (req, res) => {
    try {
      const bill = await BillLifecycleService.updatePaymentStatus({
        billId: Number(req.params.id),
        paymentStatus: req.body?.payment_status,
        userId: userIdFrom(req),
      });
      return res.status(200).json({ success: true, data: bill, message: 'Payment status updated' });
    } catch (error) { return lifecycleFailure(res, error); }
  },

  // Compatibility route: generic status transitions cannot bypass the lifecycle.
  statusHandle: async (req, res) => {
    const status = String(req.params.status || '').trim().toUpperCase();
    if (!BILL_STATUSES.includes(status)) return res.status(400).json({ success: false, message: `Invalid status: ${status}` });
    if (status === 'COMPLETED') return BillController.approve(req, res);
    if (status === 'CANCELLED') return BillController.cancel(req, res);
    if (status === 'REJECTED') return BillController.reject(req, res);
    return res.status(409).json({ success: false, message: 'Bills are created as PENDING; status cannot be reset through this endpoint' });
  },

  delete: async (req, res) => res.status(409).json({
    success: false,
    message: 'Created bills are allocation records. Cancel a pending bill instead; completed bills require a reversal flow.',
  }),
};

export default BillController;
