import { Op } from 'sequelize';
import sequelize from '../config/db.js';
import { Bill } from '../models/bill.model.js';
import { Customer } from '../models/customer.model.js';
import { ItemSale } from '../models/item-sale.model.js';
import { Product } from '../models/product.model.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';
import { SalesRefund } from '../models/sales-refund.model.js';
import { SalesRefundLine } from '../models/sales-refund-line.model.js';
import { SalesRefundEvent } from '../models/sales-refund-event.model.js';
import { User } from '../models/user.model.js';
import { normalizeRole, ROLES } from '../middlewares/auth.middleware.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import IdempotencyService from '../core/idempotency.service.js';
import { roundQty, addQty, subQty, roundMoney, roundUnitCost, parseUserQty3 } from '../core/precision.js';

const formatUserName = (u, fallbackId) => {
  if (!u) return fallbackId ? `User #${fallbackId}` : null;
  const full = `${u.first_name || ''} ${u.last_name || ''}`.trim();
  return full || u.email || (fallbackId ? `User #${fallbackId}` : null);
};

async function prepareBillRefundLines({ bill, billItems, priorLines, lines, transaction }) {
  const itemById = new Map(billItems.map((i) => [i.id, i]));
  const priorQtyByItem = new Map();
  const priorAmtByItem = new Map();
  for (const pl of priorLines) {
    priorQtyByItem.set(pl.item_sale_id, addQty(priorQtyByItem.get(pl.item_sale_id) || 0, pl.refund_qty));
    priorAmtByItem.set(pl.item_sale_id, roundMoney((priorAmtByItem.get(pl.item_sale_id) || 0) + Number(pl.line_refund_amount || 0)));
  }

  const billDiscPct = Number(bill.discount_percent || 0);
  const seenItemIds = new Set();
  const preparedLines = [];
  let totalRefundAmount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const itemSaleId = Number(raw.item_sale_id);
    if (seenItemIds.has(itemSaleId)) {
      throw new RefundError(`Duplicate item_sale_id ${itemSaleId} at line ${i + 1}`, 400, 'DUPLICATE_REFUND_LINE');
    }
    seenItemIds.add(itemSaleId);

    const itemSale = itemById.get(itemSaleId);
    if (!itemSale) throw new RefundError(`Invalid item_sale_id at line ${i + 1}`, 400, 'INVALID_REFUND_LINE');

    const qty = parseUserQty3(raw.refund_qty ?? raw.qty, `Line ${i + 1} refund quantity`, { allowZero: false });
    const soldQty = roundQty(itemSale.quantity);
    const priorQty = roundQty(priorQtyByItem.get(itemSale.id) || 0);
    if (addQty(priorQty, qty) > soldQty) {
      throw new RefundError(
        `Refund quantity (${qty}) exceeds remaining refundable quantity (${subQty(soldQty, priorQty)}) for ${itemSale.product_name}`,
        409,
        'REFUND_QTY_EXCEEDS_SOLD',
      );
    }

    const lineNetPaid = roundMoney(Number(itemSale.subtotal || 0) * (1 - billDiscPct / 100));
    const priorAmt = roundMoney(priorAmtByItem.get(itemSale.id) || 0);
    const isFullRemaining = addQty(priorQty, qty) === soldQty;
    const lineRefundAmount = isFullRemaining
      ? Math.max(0, roundMoney(lineNetPaid - priorAmt))
      : roundMoney((lineNetPaid * qty) / soldQty);

    const prod = await Product.findByPk(itemSale.product_id, { attributes: ['id', 'variant_no', 'unit', 'cost'], paranoid: false, transaction });
    const origStockOut = await Stock.findOne({
      where: { item_sale_id: itemSale.id, movement_type: 'OUT', status: 'ACTIVE' },
      attributes: ['cost'],
      transaction,
    });

    totalRefundAmount = roundMoney(totalRefundAmount + lineRefundAmount);
    preparedLines.push({
      item_sale_id: itemSale.id,
      product_id: itemSale.product_id,
      sku: itemSale.sku,
      variant_no: prod?.variant_no ?? 0,
      variant_id: itemSale.variant_id,
      product_name: itemSale.product_name,
      unit: prod?.unit || 'pcs',
      sold_qty_snapshot: soldQty,
      prior_refunded_qty_snapshot: priorQty,
      refund_qty: qty,
      unit_price_snapshot: roundMoney(itemSale.unit_price),
      line_refund_amount: lineRefundAmount,
      restock_unit_cost: roundUnitCost(origStockOut?.cost ?? prod?.cost ?? 0),
    });
  }

  return { preparedLines, totalRefundAmount };
}

SalesRefund.hasMany(SalesRefundLine, { foreignKey: 'sales_refund_id', as: 'lines' });
SalesRefundLine.belongsTo(SalesRefund, { foreignKey: 'sales_refund_id', as: 'refund' });
SalesRefund.hasMany(SalesRefundEvent, { foreignKey: 'sales_refund_id', as: 'events' });
SalesRefundEvent.belongsTo(SalesRefund, { foreignKey: 'sales_refund_id', as: 'refund' });

class RefundError extends Error {
  constructor(message, status = 400, code = 'SALES_REFUND_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function computeDerivedStatuses(refund, lines) {
  let physicalStatus = refund.physical_status;
  if (refund.approval_status === 'REJECTED') {
    return { status: 'REJECTED', financial_status: 'CANCELLED', physical_status: 'CANCELLED' };
  }
  if (refund.approval_status !== 'APPROVED') {
    return { status: 'PENDING', financial_status: 'PENDING_APPROVAL', physical_status: refund.return_expected ? 'AWAITING_RECEIPT' : 'NOT_REQUIRED' };
  }

  const settled = roundMoney(refund.settled_amount || 0);
  const total = roundMoney(refund.refund_amount || 0);
  const financialStatus = settled >= total ? 'SETTLED' : settled > 0 ? 'PARTIALLY_SETTLED' : 'AWAITING_SETTLEMENT';

  if (!refund.return_expected) {
    physicalStatus = 'NOT_REQUIRED';
  } else {
    const allReceived = lines.every((l) => roundQty(l.received_qty) >= roundQty(l.refund_qty));
    const anyReceived = lines.some((l) => roundQty(l.received_qty) > 0);
    const allInspected = lines.every(
      (l) => roundQty(addQty(l.accepted_restock_qty, l.damaged_rejected_qty)) >= roundQty(l.refund_qty),
    );
    const allRestocked = lines.every((l) => roundQty(l.stock_restored_qty) === roundQty(l.accepted_restock_qty));
    const anyInspected = lines.some((l) => roundQty(addQty(l.accepted_restock_qty, l.damaged_rejected_qty)) > 0);

    if (allReceived && allInspected && allRestocked) {
      physicalStatus = 'COMPLETED';
    } else if (anyInspected) {
      physicalStatus = 'PARTIALLY_INSPECTED';
    } else if (allReceived) {
      physicalStatus = 'RECEIVED_PENDING_INSPECTION';
    } else if (anyReceived) {
      physicalStatus = 'PARTIALLY_RECEIVED';
    } else {
      physicalStatus = 'AWAITING_RECEIPT';
    }
  }

  const overall =
    financialStatus === 'SETTLED' && (physicalStatus === 'COMPLETED' || physicalStatus === 'NOT_REQUIRED')
      ? 'COMPLETED'
      : 'APPROVED';

  return { status: overall, financial_status: financialStatus, physical_status: physicalStatus };
}

const REFUND_INCLUDE = (extra = {}) => ({
  include: [
    { model: SalesRefundLine, as: 'lines' },
    { model: SalesRefundEvent, as: 'events' },
  ],
  ...extra,
});

const loadRefundFull = (refundId, transaction) =>
  SalesRefund.findByPk(refundId, REFUND_INCLUDE(transaction ? { transaction } : {}));

const escapeLike = (value) => String(value).replace(/[\\%_]/g, '\\$&');

/**
 * Looks for an event written by the SAME operation under the SAME idempotency key.
 * `exact` ops write a single `${key}:${suffix}` event; per-line ops write
 * `${key}:${suffix}:<lineId>`. A match is only a replay when it belongs to this
 * refund and has the expected event type; otherwise the key was reused for a
 * different operation/refund and we reject (never silently succeed).
 */
async function findOperationReplayEvent({ refundId, idempotencyKey, suffix, eventType, exact, transaction }) {
  const base = `${idempotencyKey}:${suffix}`;
  const where = exact
    ? { idempotency_key: base }
    : { idempotency_key: { [Op.like]: `${escapeLike(base)}:%` } };
  const event = await SalesRefundEvent.findOne({ where, order: [['id', 'ASC']], ...(transaction ? { transaction } : {}) });
  if (!event) return null;
  if (Number(event.sales_refund_id) !== Number(refundId) || event.event_type !== eventType) {
    throw new RefundError(
      'Idempotency-Key was already used for a different refund operation',
      409,
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  return event;
}

const isIdempotencyKeyViolation = (err) =>
  err?.name === 'SequelizeUniqueConstraintError' &&
  (err?.parent?.constraint === 'sales_refund_events_idempotency_key_key' ||
    Object.prototype.hasOwnProperty.call(err?.fields || {}, 'idempotency_key'));

/**
 * Replay check before locking (cheap), again after the refund row lock (so a
 * concurrent duplicate that waited on the lock sees the committed event), and a
 * final fallback for the rare unique violation on the idempotency key, which is
 * only converted to a replay when the conflicting event verifiably belongs to
 * this operation. Any other error propagates unchanged.
 */
async function runIdempotentRefundOp({ refundId, idempotencyKey, suffix, eventType, exact, run }) {
  const replayOf = async (transaction) => {
    const event = await findOperationReplayEvent({ refundId, idempotencyKey, suffix, eventType, exact, transaction });
    return event ? loadRefundFull(refundId, transaction) : null;
  };
  try {
    return await sequelize.transaction(async (transaction) => {
      const pre = await replayOf(transaction);
      if (pre) return pre;
      return run({ transaction, replayAfterLock: () => replayOf(transaction) });
    });
  } catch (err) {
    if (isIdempotencyKeyViolation(err)) {
      const replay = await replayOf(undefined);
      if (replay) return replay;
    }
    throw err;
  }
}
const SalesRefundService = {
  RefundError,

  async listEligibleBills({ q = '', customerId = null, limit = 20 } = {}) {
    const cleanQ = String(q || '').trim();
    const cid = Number(customerId);
    const where = { status: 'COMPLETED' };
    const andClauses = [];

    if (Number.isInteger(cid) && cid > 0) {
      const customer = await Customer.findByPk(cid, { attributes: ['id', 'company_name'] });
      if (!customer) return [];
      const legacyName = String(customer.company_name || '').trim();
      const customerOr = [{ customer_id: cid }];
      if (legacyName) {
        // Legacy fallback ONLY when customer_id IS NULL (never match another registered customer)
        customerOr.push({
          [Op.and]: [
            { customer_id: { [Op.is]: null } },
            { customer_name: { [Op.iLike]: legacyName } },
          ],
        });
      }
      andClauses.push({ [Op.or]: customerOr });
      if (cleanQ) {
        andClauses.push({ bill_number: { [Op.iLike]: `%${cleanQ}%` } });
      }
    } else if (cleanQ) {
      andClauses.push({
        [Op.or]: [
          { bill_number: { [Op.iLike]: `%${cleanQ}%` } },
          { customer_name: { [Op.iLike]: `%${cleanQ}%` } },
        ],
      });
    }

    if (andClauses.length) {
      where[Op.and] = andClauses;
    }

    return Bill.findAll({
      where,
      order: [['id', 'DESC']],
      limit: Math.min(50, Math.max(1, Number(limit) || 20)),
      attributes: ['id', 'bill_number', 'customer_id', 'customer_name', 'date', 'total_amount', 'payment_status', 'status'],
    });
  },

  async getBillRefundSummary(billId) {
    const bill = await Bill.findByPk(billId, {
      include: [{ model: ItemSale, as: 'items' }],
    });
    if (!bill) throw new RefundError('Bill not found', 404, 'BILL_NOT_FOUND');
    if (bill.status !== 'COMPLETED') {
      throw new RefundError('Only COMPLETED bills are eligible for sales refunds', 409, 'BILL_NOT_COMPLETED');
    }

    const activeRefunds = await SalesRefund.findAll({
      where: { bill_id: bill.id, status: { [Op.ne]: 'REJECTED' } },
      include: [{ model: SalesRefundLine, as: 'lines' }],
      order: [['id', 'ASC']],
    });

    const refundedQtyByLine = new Map();
    const refundedAmtByLine = new Map();
    let totalRefundedAmount = 0;
    for (const r of activeRefunds) {
      totalRefundedAmount = roundMoney(totalRefundedAmount + Number(r.refund_amount || 0));
      for (const l of r.lines || []) {
        refundedQtyByLine.set(l.item_sale_id, addQty(refundedQtyByLine.get(l.item_sale_id) || 0, l.refund_qty));
        refundedAmtByLine.set(l.item_sale_id, roundMoney((refundedAmtByLine.get(l.item_sale_id) || 0) + Number(l.line_refund_amount || 0)));
      }
    }

    const billDiscPct = Number(bill.discount_percent || 0);
    const items = (bill.items || []).map((it) => {
      const soldQty = roundQty(it.quantity);
      const priorQty = roundQty(refundedQtyByLine.get(it.id) || 0);
      const remainingQty = Math.max(0, subQty(soldQty, priorQty));
      const lineNetPaid = roundMoney(Number(it.subtotal || 0) * (1 - billDiscPct / 100));
      const priorAmt = roundMoney(refundedAmtByLine.get(it.id) || 0);
      return {
        item_sale_id: it.id,
        product_id: it.product_id,
        sku: it.sku,
        variant_id: it.variant_id,
        product_name: it.product_name,
        sold_qty: soldQty,
        prior_refunded_qty: priorQty,
        remaining_refundable_qty: remainingQty,
        unit_price: roundMoney(it.unit_price),
        line_net_paid: lineNetPaid,
        prior_refunded_amount: priorAmt,
        remaining_refundable_amount: Math.max(0, roundMoney(lineNetPaid - priorAmt)),
      };
    });

    return {
      bill: {
        id: bill.id,
        bill_number: bill.bill_number,
        customer_name: bill.customer_name,
        date: bill.date,
        total_amount: Number(bill.total_amount || 0),
        payment_status: bill.payment_status,
        status: bill.status,
      },
      total_refunded_amount: totalRefundedAmount,
      items,
      refunds: activeRefunds,
    };
  },

  async createRefund({ billId, lines = [], returnExpected = true, reason = '', remarks = '', userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!Array.isArray(lines) || !lines.length) throw new RefundError('At least one refund line is required', 400, 'REFUND_LINES_REQUIRED');

    return sequelize.transaction(async (transaction) => {
      const replay = await IdempotencyService.findReplay({
        operation: 'CREATE_SALES_REFUND',
        idempotencyKey,
        payload: { billId, lines, returnExpected, reason },
        transaction,
      });
      if (replay) {
        const existing = await SalesRefund.findByPk(replay.reference_id, {
          include: [{ model: SalesRefundLine, as: 'lines' }],
          transaction,
        });
        return { refund: existing, replayed: true };
      }

      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new RefundError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'COMPLETED') throw new RefundError('Only COMPLETED bills can be refunded', 409, 'BILL_NOT_COMPLETED');

      const billItems = await ItemSale.findAll({
        where: { bill_id: bill.id },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const priorLines = await SalesRefundLine.findAll({
        include: [{ model: SalesRefund, as: 'refund', where: { bill_id: bill.id, status: { [Op.ne]: 'REJECTED' } } }],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const { preparedLines, totalRefundAmount } = await prepareBillRefundLines({
        bill,
        billItems,
        priorLines,
        lines,
        transaction,
      });

      const cashier = userId
        ? await User.findByPk(userId, { attributes: ['id', 'first_name', 'last_name', 'email'], paranoid: false, transaction })
        : null;
      const cashierName = formatUserName(cashier, userId);

      const refund = await SalesRefund.create(
        {
          refund_number: `REF-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          refund_mode: 'STANDARD',
          bill_id: bill.id,
          bill_number: bill.bill_number,
          status: 'PENDING',
          approval_status: 'REQUESTED',
          financial_status: 'PENDING_APPROVAL',
          physical_status: returnExpected ? 'AWAITING_RECEIPT' : 'NOT_REQUIRED',
          return_expected: Boolean(returnExpected),
          refund_amount: totalRefundAmount,
          settled_amount: 0,
          reason: reason ? String(reason).trim() : null,
          remarks: remarks ? String(remarks).trim() : null,
          requested_by: userId,
          requested_by_name: cashierName,
          requested_at: new Date(),
          request_idempotency_key: idempotencyKey,
        },
        { transaction },
      );

      await SalesRefundLine.bulkCreate(
        preparedLines.map((l) => ({ ...l, sales_refund_id: refund.id })),
        { transaction },
      );

      await SalesRefundEvent.create(
        {
          sales_refund_id: refund.id,
          event_type: 'REQUESTED',
          amount: totalRefundAmount,
          actor_id: userId || 0,
          idempotency_key: `${idempotencyKey}:REQUESTED`,
          metadata: { return_expected: Boolean(returnExpected) },
        },
        { transaction },
      );

      await IdempotencyService.record({
        operation: 'CREATE_SALES_REFUND',
        idempotencyKey,
        payload: { billId, lines, returnExpected, reason },
        referenceType: 'SALES_REFUND',
        referenceId: refund.id,
        transaction,
      });

      return {
        refund: await SalesRefund.findByPk(refund.id, { include: [{ model: SalesRefundLine, as: 'lines' }], transaction }),
        replayed: false,
      };
    });
  },

  async createQuickRefund({
    billId,
    lines = [],
    reason = '',
    remarks = '',
    supervisorCode,
    paymentAmount,
    paymentMethod = 'CASH',
    paymentReference = null,
    userId,
    idempotencyKey,
  }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!Array.isArray(lines) || !lines.length) throw new RefundError('At least one refund line is required', 400, 'REFUND_LINES_REQUIRED');
    const trimmedCode = String(supervisorCode || '').trim();
    if (!/^\d{5}$/.test(trimmedCode)) {
      throw new RefundError('Supervisor 5-digit code is required', 400, 'INVALID_SUPERVISOR_CODE');
    }

    return sequelize.transaction(async (transaction) => {
      const replay = await IdempotencyService.findReplay({
        operation: 'CREATE_QUICK_SALES_REFUND',
        idempotencyKey,
        payload: { billId, lines, reason, paymentAmount },
        transaction,
      });
      if (replay) {
        return { refund: await loadRefundFull(replay.reference_id, transaction), replayed: true };
      }

      let supervisor = await User.findOne({
        where: { supervisor_code: trimmedCode, status: 'ACTIVE' },
        attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
        transaction,
      });
      if (!supervisor && trimmedCode === '00000') {
        const defaultAdmins = await User.findAll({
          where: {
            supervisor_code: null,
            status: 'ACTIVE',
            role: { [Op.in]: ['super_admin', 'SUPER_ADMIN', 'admin', 'ADMIN'] },
          },
          attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
          order: [['id', 'ASC']],
          transaction,
        });
        supervisor = defaultAdmins.find((u) => u.id === userId) || defaultAdmins[0] || null;
      }
      if (!supervisor) {
        throw new RefundError('Invalid supervisor authorization code', 403, 'INVALID_SUPERVISOR_CODE');
      }
      if (![ROLES.ADMIN, ROLES.SUPER_ADMIN].includes(normalizeRole(supervisor.role))) {
        throw new RefundError('Supervisor code does not belong to an authorized administrator', 403, 'FORBIDDEN_SUPERVISOR_ROLE');
      }

      const cashier = userId
        ? await User.findByPk(userId, { attributes: ['id', 'first_name', 'last_name', 'email'], paranoid: false, transaction })
        : null;
      const cashierName = formatUserName(cashier, userId);
      const supervisorName = formatUserName(supervisor, supervisor.id);

      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new RefundError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'COMPLETED') throw new RefundError('Only COMPLETED bills can be refunded', 409, 'BILL_NOT_COMPLETED');

      const billItems = await ItemSale.findAll({
        where: { bill_id: bill.id },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const priorLines = await SalesRefundLine.findAll({
        include: [{ model: SalesRefund, as: 'refund', where: { bill_id: bill.id, status: { [Op.ne]: 'REJECTED' } } }],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const { preparedLines, totalRefundAmount } = await prepareBillRefundLines({
        bill,
        billItems,
        priorLines,
        lines,
        transaction,
      });

      const rawPaid = paymentAmount === undefined || paymentAmount === null || paymentAmount === ''
        ? totalRefundAmount
        : Number(paymentAmount);
      if (!Number.isFinite(rawPaid) || rawPaid < 0) {
        throw new RefundError('Payment amount must be a valid non-negative number', 400, 'INVALID_PAYMENT_AMOUNT');
      }
      const paidNow = roundMoney(rawPaid);
      if (paidNow > totalRefundAmount) {
        throw new RefundError(
          `Payment amount (${paidNow}) exceeds refund amount (${totalRefundAmount})`,
          409,
          'OVER_SETTLEMENT_NOT_ALLOWED',
        );
      }

      const financialStatus = paidNow === 0
        ? 'AWAITING_SETTLEMENT'
        : paidNow >= totalRefundAmount
          ? 'SETTLED'
          : 'PARTIALLY_SETTLED';
      const overallStatus = financialStatus === 'SETTLED' ? 'COMPLETED' : 'APPROVED';
      const now = new Date();

      const productIdsToLock = [...new Set(preparedLines.map((l) => Number(l.product_id)))];
      await InventoryCoreService.lockCatalogIdentities(
        productIdsToLock.map((id) => ({ item_type: 'PRODUCT', fk_id: id })),
        transaction,
      );

      const refund = await SalesRefund.create(
        {
          refund_number: `QREF-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          refund_mode: 'QUICK',
          bill_id: bill.id,
          bill_number: bill.bill_number,
          status: overallStatus,
          approval_status: 'APPROVED',
          financial_status: financialStatus,
          physical_status: 'COMPLETED',
          return_expected: true,
          refund_amount: totalRefundAmount,
          settled_amount: paidNow,
          reason: reason ? String(reason).trim() : null,
          remarks: remarks ? String(remarks).trim() : null,
          requested_by: userId,
          requested_by_name: cashierName,
          requested_at: now,
          approved_by: supervisor.id,
          authorized_by_name: supervisorName,
          approved_at: now,
          settled_by: paidNow > 0 ? userId : null,
          settled_at: paidNow > 0 ? now : null,
          request_idempotency_key: idempotencyKey,
        },
        { transaction },
      );

      const createdLines = await SalesRefundLine.bulkCreate(
        preparedLines.map((l) => ({
          ...l,
          sales_refund_id: refund.id,
          received_qty: l.refund_qty,
          accepted_restock_qty: l.refund_qty,
          damaged_rejected_qty: 0,
          stock_restored_qty: l.refund_qty,
        })),
        { transaction, returning: true },
      );

      await SalesRefundEvent.create(
        {
          sales_refund_id: refund.id,
          event_type: 'REQUESTED',
          amount: totalRefundAmount,
          actor_id: userId || 0,
          idempotency_key: `${idempotencyKey}:REQUESTED`,
          metadata: { refund_mode: 'QUICK', requested_by_name: cashierName },
        },
        { transaction },
      );

      await SalesRefundEvent.create(
        {
          sales_refund_id: refund.id,
          event_type: 'APPROVED',
          actor_id: supervisor.id,
          idempotency_key: `${idempotencyKey}:APPROVED`,
          metadata: { refund_mode: 'QUICK', authorized_by_name: supervisorName },
        },
        { transaction },
      );

      if (paidNow > 0) {
        await SalesRefundEvent.create(
          {
            sales_refund_id: refund.id,
            event_type: 'FINANCIAL_SETTLED',
            amount: paidNow,
            actor_id: userId || 0,
            idempotency_key: `${idempotencyKey}:SETTLED`,
            metadata: {
              refund_mode: 'QUICK',
              payment_method: paymentMethod || 'CASH',
              payment_reference: paymentReference || null,
            },
          },
          { transaction },
        );
      }

      const createdStockMovements = [];
      for (const line of createdLines) {
        const restockEvent = await SalesRefundEvent.create(
          {
            sales_refund_id: refund.id,
            sales_refund_line_id: line.id,
            event_type: 'STOCK_RESTORED',
            qty: line.refund_qty,
            actor_id: supervisor.id,
            idempotency_key: `${idempotencyKey}:RESTOCK:${line.id}`,
          },
          { transaction },
        );

        const movement = await Stock.create(
          {
            item_type: 'PRODUCT',
            fk_id: line.product_id,
            sku: line.sku,
            variant_id: line.variant_id,
            item_name: line.product_name,
            batch_number: refund.refund_number,
            bill_id: bill.id,
            item_sale_id: line.item_sale_id,
            sales_refund_id: refund.id,
            sales_refund_line_id: line.id,
            sales_refund_event_id: restockEvent.id,
            cost: roundUnitCost(line.restock_unit_cost || 0),
            date: now.toISOString().slice(0, 10),
            qty: line.refund_qty,
            unit: line.unit || 'pcs',
            movement_type: 'IN',
            source: 'CUSTOMER_RETURN',
            entry_kind: 'ORIGINAL',
            status: 'ACTIVE',
            approver_id: supervisor.id,
            createdBy: userId,
            description: `Quick Refund ${refund.refund_number} (Bill ${bill.bill_number}) — Authorized by ${supervisorName}`,
          },
          { transaction },
        );
        createdStockMovements.push(movement);
      }

      if (createdStockMovements.length) {
        await refreshCurrentValueBulk(createdStockMovements, { transaction });
      }

      await IdempotencyService.record({
        operation: 'CREATE_QUICK_SALES_REFUND',
        idempotencyKey,
        payload: { billId, lines, reason, paymentAmount },
        referenceType: 'SALES_REFUND',
        referenceId: refund.id,
        transaction,
      });

      return { refund: await loadRefundFull(refund.id, transaction), replayed: false };
    });
  },

  async approveRefund({ refundId, approvalRemarks = '', userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    return runIdempotentRefundOp({
      refundId, idempotencyKey, suffix: 'APPROVED', eventType: 'APPROVED', exact: true,
      run: async ({ transaction, replayAfterLock }) => {
        const refund = await SalesRefund.findByPk(refundId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
        const replay = await replayAfterLock();
        if (replay) return replay;
        if (refund.approval_status !== 'REQUESTED') {
          throw new RefundError(`Refund is already ${refund.approval_status}`, 409, 'REFUND_NOT_REQUESTED');
        }

        const nextPhysical = refund.return_expected ? 'AWAITING_RECEIPT' : 'NOT_REQUIRED';
        await refund.update(
          {
            status: 'APPROVED',
            approval_status: 'APPROVED',
            financial_status: 'AWAITING_SETTLEMENT',
            physical_status: nextPhysical,
            approval_remarks: approvalRemarks ? String(approvalRemarks).trim() : null,
            approved_by: userId,
            approved_at: new Date(),
          },
          { transaction },
        );

        await SalesRefundEvent.create(
          {
            sales_refund_id: refund.id,
            event_type: 'APPROVED',
            actor_id: userId || 0,
            idempotency_key: `${idempotencyKey}:APPROVED`,
            metadata: { approval_remarks: approvalRemarks || null },
          },
          { transaction },
        );

        return loadRefundFull(refund.id, transaction);
      },
    });
  },

  async rejectRefund({ refundId, rejectionReason = '', userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!String(rejectionReason || '').trim()) throw new RefundError('rejection_reason is required', 400, 'REJECTION_REASON_REQUIRED');
    return runIdempotentRefundOp({
      refundId, idempotencyKey, suffix: 'REJECTED', eventType: 'REJECTED', exact: true,
      run: async ({ transaction, replayAfterLock }) => {
        const refund = await SalesRefund.findByPk(refundId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
        const replay = await replayAfterLock();
        if (replay) return replay;
        if (refund.approval_status !== 'REQUESTED') {
          throw new RefundError(`Refund is already ${refund.approval_status}`, 409, 'REFUND_NOT_REQUESTED');
        }

        await refund.update(
          {
            status: 'REJECTED',
            approval_status: 'REJECTED',
            financial_status: 'CANCELLED',
            physical_status: 'CANCELLED',
            rejection_reason: String(rejectionReason).trim(),
            rejected_by: userId,
            rejected_at: new Date(),
          },
          { transaction },
        );

        await SalesRefundEvent.create(
          {
            sales_refund_id: refund.id,
            event_type: 'REJECTED',
            actor_id: userId || 0,
            idempotency_key: `${idempotencyKey}:REJECTED`,
            metadata: { rejection_reason: String(rejectionReason).trim() },
          },
          { transaction },
        );

        return loadRefundFull(refund.id, transaction);
      },
    });
  },

  async settleRefund({ refundId, paymentAmount, method = 'CASH', reference = '', userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    const amount = roundMoney(paymentAmount);
    if (!Number.isFinite(amount) || amount <= 0) throw new RefundError('payment_amount must be greater than zero', 400, 'INVALID_PAYMENT_AMOUNT');

    return runIdempotentRefundOp({
      refundId, idempotencyKey, suffix: 'SETTLE', eventType: 'FINANCIAL_SETTLED', exact: true,
      run: async ({ transaction, replayAfterLock }) => {
        const refund = await SalesRefund.findByPk(refundId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
        const replay = await replayAfterLock();
        if (replay) return replay;
        if (refund.approval_status !== 'APPROVED') throw new RefundError('Refund must be APPROVED before financial settlement', 409, 'REFUND_NOT_APPROVED');
        if (refund.financial_status === 'SETTLED') throw new RefundError('Refund is already fully settled', 409, 'REFUND_ALREADY_SETTLED');

        const nextSettled = roundMoney(Number(refund.settled_amount || 0) + amount);
        if (nextSettled > Number(refund.refund_amount || 0)) {
          throw new RefundError(`Settlement exceeds remaining refundable balance`, 409, 'SETTLEMENT_EXCEEDS_REFUND');
        }

        const lines = await SalesRefundLine.findAll({ where: { sales_refund_id: refund.id }, transaction, lock: transaction.LOCK.UPDATE });
        refund.settled_amount = nextSettled;
        const derived = computeDerivedStatuses(refund, lines);

        await refund.update(
          {
            settled_amount: nextSettled,
            settled_by: userId,
            settled_at: new Date(),
            ...derived,
          },
          { transaction },
        );

        await SalesRefundEvent.create(
          {
            sales_refund_id: refund.id,
            event_type: 'FINANCIAL_SETTLED',
            amount,
            actor_id: userId || 0,
            idempotency_key: `${idempotencyKey}:SETTLE`,
            metadata: { method, reference },
          },
          { transaction },
        );

        return loadRefundFull(refund.id, transaction);
      },
    });
  },

  async receiveGoods({ refundId, items = [], userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!Array.isArray(items) || !items.length) throw new RefundError('items array is required', 400, 'ITEMS_REQUIRED');

    // Per-line events are written as `${key}:RECEIVE:<lineId>`; replay looks up that exact scoped prefix.
    return runIdempotentRefundOp({
      refundId, idempotencyKey, suffix: 'RECEIVE', eventType: 'GOODS_RECEIVED', exact: false,
      run: async ({ transaction, replayAfterLock }) => {
        const refund = await SalesRefund.findByPk(refundId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
        const replay = await replayAfterLock();
        if (replay) return replay;
        if (refund.approval_status !== 'APPROVED') throw new RefundError('Refund must be APPROVED before receiving goods', 409, 'REFUND_NOT_APPROVED');
        if (!refund.return_expected) throw new RefundError('This refund does not expect physical goods return', 409, 'PHYSICAL_RETURN_NOT_REQUIRED');

        const lines = await SalesRefundLine.findAll({ where: { sales_refund_id: refund.id }, transaction, lock: transaction.LOCK.UPDATE });
        const lineById = new Map(lines.map((l) => [l.id, l]));
        const seenLines = new Set();

        for (const raw of items) {
          const line = lineById.get(Number(raw.sales_refund_line_id));
          if (!line) throw new RefundError('Invalid sales_refund_line_id', 400, 'INVALID_REFUND_LINE');
          if (seenLines.has(line.id)) throw new RefundError('A refund line may appear only once per receive request', 400, 'DUPLICATE_REFUND_LINE');
          seenLines.add(line.id);
          const qty = parseUserQty3(raw.qty ?? raw.received_qty, 'Received quantity', { allowZero: false });
          const nextReceived = addQty(line.received_qty, qty);
          if (nextReceived > roundQty(line.refund_qty)) {
            throw new RefundError(`Received quantity exceeds refund quantity for ${line.product_name}`, 409, 'RECEIVED_EXCEEDS_REFUND');
          }
          await line.update({ received_qty: nextReceived }, { transaction });
          await SalesRefundEvent.create(
            {
              sales_refund_id: refund.id,
              sales_refund_line_id: line.id,
              event_type: 'GOODS_RECEIVED',
              qty,
              actor_id: userId || 0,
              idempotency_key: `${idempotencyKey}:RECEIVE:${line.id}`,
            },
            { transaction },
          );
        }

        const refreshedLines = await SalesRefundLine.findAll({ where: { sales_refund_id: refund.id }, transaction });
        const derived = computeDerivedStatuses(refund, refreshedLines);
        await refund.update(derived, { transaction });

        return loadRefundFull(refund.id, transaction);
      },
    });
  },

  async inspectGoods({ refundId, items = [], userId, idempotencyKey }) {
    if (!idempotencyKey) throw new RefundError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!Array.isArray(items) || !items.length) throw new RefundError('items array is required', 400, 'ITEMS_REQUIRED');

    // Per-line events are written as `${key}:INSPECT:<lineId>` (+ `${key}:RESTOCK:<lineId>`).
    return runIdempotentRefundOp({
      refundId, idempotencyKey, suffix: 'INSPECT', eventType: 'GOODS_INSPECTED', exact: false,
      run: async ({ transaction, replayAfterLock }) => {
        const refund = await SalesRefund.findByPk(refundId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
        const replay = await replayAfterLock();
        if (replay) return replay;
        if (refund.approval_status !== 'APPROVED') throw new RefundError('Refund must be APPROVED before inspection', 409, 'REFUND_NOT_APPROVED');
        if (!refund.return_expected) throw new RefundError('This refund does not expect physical goods return', 409, 'PHYSICAL_RETURN_NOT_REQUIRED');

        const lines = await SalesRefundLine.findAll({ where: { sales_refund_id: refund.id }, transaction, lock: transaction.LOCK.UPDATE });
        const lineById = new Map(lines.map((l) => [l.id, l]));

        const productIdsToLock = [...new Set(lines.map((l) => Number(l.product_id)))];
        await InventoryCoreService.lockCatalogIdentities(
          productIdsToLock.map((id) => ({ item_type: 'PRODUCT', fk_id: id })),
          transaction,
        );

        const createdStockMovements = [];
        const seenLines = new Set();
        for (const raw of items) {
          const line = lineById.get(Number(raw.sales_refund_line_id));
          if (!line) throw new RefundError('Invalid sales_refund_line_id', 400, 'INVALID_REFUND_LINE');
          if (seenLines.has(line.id)) throw new RefundError('A refund line may appear only once per inspection request', 400, 'DUPLICATE_REFUND_LINE');
          seenLines.add(line.id);

          const acceptedQty = raw.accepted_qty != null && Number(raw.accepted_qty) > 0
            ? parseUserQty3(raw.accepted_qty, 'Accepted quantity', { allowZero: false })
            : 0;
          const damagedQty = raw.damaged_qty != null && Number(raw.damaged_qty) > 0
            ? parseUserQty3(raw.damaged_qty, 'Damaged quantity', { allowZero: false })
            : 0;
          if (acceptedQty <= 0 && damagedQty <= 0) {
            throw new RefundError('Specify accepted_qty or damaged_qty > 0', 400, 'INVALID_INSPECTION_QTY');
          }

          const totalNew = addQty(acceptedQty, damagedQty);
          const alreadyInspected = addQty(line.accepted_restock_qty, line.damaged_rejected_qty);
          if (addQty(alreadyInspected, totalNew) > roundQty(line.received_qty)) {
            throw new RefundError(
              `Cannot inspect more than physically received (${line.received_qty}) for ${line.product_name}`,
              409,
              'INSPECT_EXCEEDS_RECEIVED',
            );
          }

          await SalesRefundEvent.create(
            {
              sales_refund_id: refund.id,
              sales_refund_line_id: line.id,
              event_type: 'GOODS_INSPECTED',
              qty: totalNew,
              actor_id: userId || 0,
              idempotency_key: `${idempotencyKey}:INSPECT:${line.id}`,
              metadata: { accepted_qty: acceptedQty, damaged_qty: damagedQty, damage_reason: raw.damage_reason || null },
            },
            { transaction },
          );

          let nextRestored = roundQty(line.stock_restored_qty);
          if (acceptedQty > 0) {
            const restockEvent = await SalesRefundEvent.create(
              {
                sales_refund_id: refund.id,
                sales_refund_line_id: line.id,
                event_type: 'STOCK_RESTORED',
                qty: acceptedQty,
                actor_id: userId || 0,
                idempotency_key: `${idempotencyKey}:RESTOCK:${line.id}`,
              },
              { transaction },
            );

            const movement = await Stock.create(
              {
                item_type: 'PRODUCT',
                fk_id: line.product_id,
                sku: line.sku,
                variant_id: line.variant_id,
                item_name: line.product_name,
                batch_number: refund.refund_number,
                bill_id: refund.bill_id,
                item_sale_id: line.item_sale_id,
                sales_refund_id: refund.id,
                sales_refund_line_id: line.id,
                sales_refund_event_id: restockEvent.id,
                cost: roundUnitCost(line.restock_unit_cost || 0),
                date: new Date().toISOString().slice(0, 10),
                qty: acceptedQty,
                unit: line.unit || 'pcs',
                movement_type: 'IN',
                source: 'CUSTOMER_RETURN',
                entry_kind: 'ORIGINAL',
                status: 'ACTIVE',
                approver_id: userId,
                createdBy: userId,
                description: `Restocked from Sales Refund ${refund.refund_number} (Bill ${refund.bill_number})`,
              },
              { transaction },
            );
            createdStockMovements.push(movement);
            nextRestored = addQty(nextRestored, acceptedQty);
          }

          await line.update(
            {
              accepted_restock_qty: addQty(line.accepted_restock_qty, acceptedQty),
              damaged_rejected_qty: addQty(line.damaged_rejected_qty, damagedQty),
              stock_restored_qty: nextRestored,
            },
            { transaction },
          );
        }

        if (createdStockMovements.length) {
          await refreshCurrentValueBulk(createdStockMovements, { transaction });
        }

        const refreshedLines = await SalesRefundLine.findAll({ where: { sales_refund_id: refund.id }, transaction });
        const derived = computeDerivedStatuses(refund, refreshedLines);
        await refund.update(derived, { transaction });

        return loadRefundFull(refund.id, transaction);
      },
    });
  },

  async listRefunds({ page = 1, limit = 25, status = 'ALL' } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const where = {};
    if (status && status !== 'ALL') where.status = String(status).toUpperCase();
    const { rows, count } = await SalesRefund.findAndCountAll({
      where,
      include: [{ model: SalesRefundLine, as: 'lines' }],
      order: [['id', 'DESC']],
      limit: safeLimit,
      offset: (safePage - 1) * safeLimit,
      distinct: true,
    });

    const missingUserIds = new Set();
    for (const r of rows) {
      if (r.requested_by && !r.requested_by_name) missingUserIds.add(r.requested_by);
      if (r.approved_by && !r.authorized_by_name) missingUserIds.add(r.approved_by);
    }
    if (missingUserIds.size > 0) {
      const users = await User.findAll({
        where: { id: { [Op.in]: [...missingUserIds] } },
        attributes: ['id', 'first_name', 'last_name', 'email'],
        paranoid: false,
      });
      const userMap = new Map(users.map((u) => [u.id, formatUserName(u, u.id)]));
      for (const r of rows) {
        if (r.requested_by && !r.requested_by_name) r.setDataValue('requested_by_name', userMap.get(r.requested_by) || null);
        if (r.approved_by && !r.authorized_by_name) r.setDataValue('authorized_by_name', userMap.get(r.approved_by) || null);
      }
    }

    return { rows, total: count, page: safePage, limit: safeLimit, pages: Math.ceil(count / safeLimit) || 1 };
  },

  async getRefundById(id) {
    const refund = await SalesRefund.findByPk(id, {
      include: [
        { model: SalesRefundLine, as: 'lines' },
        { model: SalesRefundEvent, as: 'events', order: [['id', 'ASC']] },
      ],
    });
    if (!refund) throw new RefundError('Sales refund not found', 404, 'REFUND_NOT_FOUND');
    return refund;
  },
};

export default SalesRefundService;
