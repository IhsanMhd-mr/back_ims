import SalesRefundService from '../services/salesRefund.service.js';

const userIdFrom = (req) => Number(req.user?.id || req.userId || 0) || null;
const fail = (res, err) =>
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Sales refund operation failed',
    code: err.code,
    details: err.details,
  });

const SalesRefundController = {
  eligibleBills: async (req, res) => {
    res.locals.noCache = true;
    try {
      const data = await SalesRefundService.listEligibleBills({
        q: req.query.q,
        customerId: req.query.customer_id,
        limit: req.query.limit,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  billSummary: async (req, res) => {
    res.locals.noCache = true;
    try {
      const data = await SalesRefundService.getBillRefundSummary(Number(req.params.billId));
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  create: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const result = await SalesRefundService.createRefund({
        billId: Number(req.body?.bill_id),
        lines: req.body?.lines || [],
        returnExpected: req.body?.return_expected !== false,
        reason: req.body?.reason,
        remarks: req.body?.remarks,
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, data: result.refund, replayed: result.replayed });
    } catch (err) { return fail(res, err); }
  },
  createQuick: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const result = await SalesRefundService.createQuickRefund({
        billId: Number(req.body?.bill_id),
        lines: req.body?.lines || [],
        reason: req.body?.reason,
        remarks: req.body?.remarks,
        supervisorCode: req.body?.supervisor_code,
        paymentAmount: req.body?.payment_amount,
        paymentMethod: req.body?.payment_method,
        paymentReference: req.body?.payment_reference,
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(result.replayed ? 200 : 201).json({ success: true, data: result.refund, replayed: result.replayed });
    } catch (err) { return fail(res, err); }
  },
  approve: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const data = await SalesRefundService.approveRefund({
        refundId: Number(req.params.id),
        approvalRemarks: req.body?.approval_remarks,
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  reject: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const data = await SalesRefundService.rejectRefund({
        refundId: Number(req.params.id),
        rejectionReason: req.body?.rejection_reason,
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  settle: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const data = await SalesRefundService.settleRefund({
        refundId: Number(req.params.id),
        paymentAmount: req.body?.payment_amount,
        method: req.body?.method,
        reference: req.body?.reference,
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  receiveGoods: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const data = await SalesRefundService.receiveGoods({
        refundId: Number(req.params.id),
        items: req.body?.items || [],
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  inspect: async (req, res) => {
    try {
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim() || null;
      const data = await SalesRefundService.inspectGoods({
        refundId: Number(req.params.id),
        items: req.body?.items || [],
        userId: userIdFrom(req),
        idempotencyKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
  list: async (req, res) => {
    res.locals.noCache = true;
    try {
      const data = await SalesRefundService.listRefunds(req.query);
      return res.status(200).json({ success: true, data: data.rows, meta: data });
    } catch (err) { return fail(res, err); }
  },
  getById: async (req, res) => {
    res.locals.noCache = true;
    try {
      const data = await SalesRefundService.getRefundById(Number(req.params.id));
      return res.status(200).json({ success: true, data });
    } catch (err) { return fail(res, err); }
  },
};

export default SalesRefundController;
