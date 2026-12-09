import { Op } from 'sequelize';
import sequelize from '../config/db.js';
import { Product } from '../models/product.model.js';
import { Bill } from '../models/bill.model.js';
import { ItemSale } from '../models/item-sale.model.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';
import { BillAllocation } from '../models/bill-allocation.model.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import IdempotencyService from '../core/idempotency.service.js';
import { createNegativeStockAckToken, verifyNegativeStockAckToken } from '../core/negativeStockAck.js';
import { roundQty, roundMoney, subQty, addQty, parseUserQty3 } from '../core/precision.js';

const INVENTORY_TYPE = 'PRODUCT';
const ALLOWED_PAYMENT_STATUSES = ['UNPAID', 'PAID', 'PARTIAL'];

class LifecycleError extends Error {
  constructor(message, status = 400, code = 'BILL_LIFECYCLE_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const normalizePaymentStatus = (value, fallback = 'UNPAID') => {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const normalized = String(value).trim().toUpperCase();
  if (!ALLOWED_PAYMENT_STATUSES.includes(normalized)) {
    throw new LifecycleError(
      `Invalid payment_status "${value}". Must be UNPAID, PAID, or PARTIAL`,
      400,
      'INVALID_PAYMENT_STATUS',
    );
  }
  return normalized;
};

const toNumber = (value, field) => {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new LifecycleError(`${field} must be numeric`);
  return number;
};

async function lockProducts(productIds, transaction) {
  const { products } = await InventoryCoreService.lockCatalogIdentities(
    productIds.map((id) => ({ item_type: INVENTORY_TYPE, fk_id: id })),
    transaction,
  ).catch((err) => {
    throw new LifecycleError(err.message, err.status || 409, err.code || 'PRODUCT_UNAVAILABLE');
  });
  return products;
}

function requirementsFromLines(lines) {
  const requirements = new Map();
  for (const line of lines) {
    requirements.set(line.product_id, roundQty((requirements.get(line.product_id) || 0) + line.quantity));
  }
  return requirements;
}

async function resolveBillLines(rawProducts, transaction) {
  if (!Array.isArray(rawProducts) || !rawProducts.length) {
    throw new LifecycleError('products array is required');
  }
  const variantIds = rawProducts
    .map((line) => String(line?.variant_id || line?.product_id || '').trim())
    .filter(Boolean);
  if (!variantIds.length) throw new LifecycleError('No valid product variant identifiers supplied');

  const products = await Product.findAll({
    where: {
      [Op.or]: [
        { variant_id: variantIds },
        { id: variantIds.filter((value) => /^\d+$/.test(value)).map(Number) },
      ],
    },
    transaction,
  });
  const byVariant = new Map(products.map((product) => [String(product.variant_id), product]));
  const byId = new Map(products.map((product) => [String(product.id), product]));

  return rawProducts.map((raw, index) => {
    const reference = String(raw?.variant_id || raw?.product_id || '').trim();
    const product = byVariant.get(reference) || byId.get(reference);
    if (!product || product.status !== 'ACTIVE') {
      throw new LifecycleError(`Product not found or inactive for line ${index + 1}`, 409, 'PRODUCT_UNAVAILABLE');
    }
    let quantity;
    try {
      quantity = parseUserQty3(raw.quantity ?? raw.qty, `Line ${index + 1} quantity`, { allowZero: false });
    } catch (err) {
      throw new LifecycleError(err.message, err.status || 400, err.code || 'BILL_LIFECYCLE_ERROR');
    }
    const unitPrice = raw.unit_price == null
      ? roundMoney(product.mrp || 0)
      : roundMoney(toNumber(raw.unit_price, `Line ${index + 1} unit_price`));
    if (unitPrice < 0) throw new LifecycleError(`Line ${index + 1} unit_price cannot be negative`);
    const discountPercent = toNumber(raw.discount_percent ?? 0, `Line ${index + 1} discount_percent`);
    if (discountPercent < 0 || discountPercent > 100) {
      throw new LifecycleError(`Line ${index + 1} discount_percent must be between 0 and 100`);
    }
    const subtotal = roundMoney(quantity * unitPrice * (1 - discountPercent / 100));
    return {
      product_id: product.id,
      product_name: product.name,
      sku: product.sku,
      variant_id: product.variant_id,
      quantity,
      unit_price: unitPrice,
      discount_percent: discountPercent,
      subtotal,
      unit: product.unit || 'pcs',
      catalog_cost: roundMoney(product.cost || 0),
    };
  });
}

function billTotals(lines, billDiscountPercent) {
  const subtotal = roundMoney(lines.reduce((sum, line) => sum + line.subtotal, 0));
  const discount = toNumber(billDiscountPercent ?? 0, 'discount_percent');
  if (discount < 0 || discount > 100) throw new LifecycleError('discount_percent must be between 0 and 100');
  return {
    subtotal,
    discount_percent: discount,
    total_amount: roundMoney(subtotal * (1 - discount / 100)),
  };
}

async function findIdempotentBill(idempotencyKey, body, transaction) {
  const { negative_stock_ack_token: _tok, ...idempotentBody } = body || {};
  const existing = await IdempotencyService.findReplay({
    operation: 'CREATE_BILL',
    idempotencyKey,
    payload: idempotentBody,
    transaction,
  }).catch((err) => {
    throw new LifecycleError(err.message, err.status || 409, err.code || 'IDEMPOTENCY_KEY_REUSED');
  });
  if (!existing) return null;
  const bill = await Bill.findByPk(existing.bill_id, {
    include: [{ model: ItemSale, as: 'items' }],
    transaction,
  });
  if (!bill) throw new LifecycleError('Idempotency record refers to a missing bill', 409, 'IDEMPOTENCY_RECORD_INVALID');
  return bill;
}

const BillLifecycleService = {
  LifecycleError,

  async checkAvailability({ body, userId = null }) {
    const lines = await resolveBillLines(Array.isArray(body?.products) ? body.products : body?.items);
    const requirements = requirementsFromLines(lines);
    const balances = await InventoryCoreService.getBalances(
      [...requirements.keys()].map((id) => ({ item_type: INVENTORY_TYPE, fk_id: id })),
    );
    const lineMetaByProd = new Map(lines.map((l) => [l.product_id, l]));
    const items = [];
    const shortages = [];
    for (const [productId, reqQty] of requirements.entries()) {
      const bal = balances.get(`${INVENTORY_TYPE}:${productId}`) || { owned: 0, reserved: 0, available: 0 };
      const meta = lineMetaByProd.get(productId);
      const resulting = subQty(bal.available, reqQty);
      const row = {
        product_id: productId,
        sku: meta?.sku,
        variant_id: meta?.variant_id,
        product_name: meta?.product_name,
        unit: meta?.unit || 'pcs',
        owned_qty: bal.owned,
        reserved_qty: bal.reserved,
        available_qty: bal.available,
        requested_qty: reqQty,
        resulting_qty: resulting,
        is_negative: resulting < 0,
      };
      items.push(row);
      if (resulting < 0) shortages.push(row);
    }
    const ack = shortages.length > 0
      ? createNegativeStockAckToken({
          actorId: userId,
          operation: 'SUBMIT_PENDING_BILL',
          items: [...requirements.entries()].map(([id, qty]) => ({ item_type: INVENTORY_TYPE, fk_id: id, qty })),
          shortages,
        })
      : null;
    return {
      has_negative_sale: shortages.length > 0,
      items,
      shortages,
      negative_stock_ack_token: ack?.token || null,
      negative_stock_ack_expires_at: ack?.expiresAt || null,
    };
  },

  /**
   * Creates a PENDING bill and reserves active BillAllocations.
   * Negative aggregate inventory is allowed by business rule, but requires
   * explicit negative-stock acknowledgement when resulting available < 0.
   */
  async create({ body, userId = null, idempotencyKey = null }) {
    return sequelize.transaction(async (transaction) => {
      const replay = await findIdempotentBill(idempotencyKey, body, transaction);
      if (replay) return { bill: replay, replayed: true };

      const customerName = String(body.customer_name || body.customer || '').trim();
      if (!customerName) throw new LifecycleError('customer_name is required');
      const lines = await resolveBillLines(Array.isArray(body.products) ? body.products : body.items, transaction);
      const requirements = requirementsFromLines(lines);

      // Lock product rows in deterministic order to serialize concurrent sales & replays
      await lockProducts([...requirements.keys()], transaction);
      const replayAfterLock = await findIdempotentBill(idempotencyKey, body, transaction);
      if (replayAfterLock) return { bill: replayAfterLock, replayed: true };

      const balances = await InventoryCoreService.getBalances(
        [...requirements.keys()].map((id) => ({ item_type: INVENTORY_TYPE, fk_id: id })),
        transaction,
      );
      const lineMetaByProd = new Map(lines.map((l) => [l.product_id, l]));
      const shortages = [];
      for (const [productId, reqQty] of requirements.entries()) {
        const bal = balances.get(`${INVENTORY_TYPE}:${productId}`) || { owned: 0, reserved: 0, available: 0 };
        const resulting = subQty(bal.available, reqQty);
        if (resulting < 0) {
          const meta = lineMetaByProd.get(productId);
          shortages.push({
            product_id: productId,
            sku: meta?.sku,
            variant_id: meta?.variant_id,
            product_name: meta?.product_name,
            available_qty: bal.available,
            requested_qty: reqQty,
            resulting_qty: resulting,
          });
        }
      }

      if (shortages.length > 0) {
        const ackParams = {
          actorId: userId,
          operation: 'SUBMIT_PENDING_BILL',
          items: [...requirements.entries()].map(([id, qty]) => ({ item_type: INVENTORY_TYPE, fk_id: id, qty })),
          shortages,
        };
        const check = verifyNegativeStockAckToken(body.negative_stock_ack_token, ackParams);
        if (!check.valid) {
          const fresh = createNegativeStockAckToken(ackParams);
          throw new LifecycleError(
            'NEGATIVE SALE NOTICE: This sale will result in negative stock. Confirmation is required.',
            409,
            'NEGATIVE_STOCK_CONFIRMATION_REQUIRED',
            {
              reason: check.reason,
              shortages,
              negative_stock_ack_token: fresh.token,
              negative_stock_ack_expires_at: fresh.expiresAt,
            },
          );
        }
      }

      const totals = billTotals(lines, body.discount_percent);
      const bill = await Bill.create({
        bill_number: `BILL-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        customer_name: customerName,
        date: body.date ? new Date(body.date) : new Date(),
        ...totals,
        status: 'PENDING',
        payment_status: normalizePaymentStatus(body.payment_status, 'UNPAID'),
        customer_id: body.customer_id || null,
        seller_id: body.seller_id || null,
        created_by: userId,
      }, { transaction });

      const itemRows = await ItemSale.bulkCreate(
        lines.map(({ unit: _u, catalog_cost: _c, ...line }) => ({ ...line, bill_id: bill.id })),
        { transaction, returning: true },
      );

      await BillAllocation.bulkCreate(
        itemRows.map((item) => ({
          bill_id: bill.id,
          item_sale_id: item.id,
          item_type: INVENTORY_TYPE,
          fk_id: item.product_id,
          sku: item.sku,
          variant_id: item.variant_id,
          quantity: item.quantity,
          status: 'ACTIVE',
          created_by: userId,
        })),
        { transaction },
      );

      if (idempotencyKey) {
        const { negative_stock_ack_token: _tok, ...idempotentBody } = body || {};
        await IdempotencyService.record({
          operation: 'CREATE_BILL',
          idempotencyKey,
          payload: idempotentBody,
          billId: bill.id,
          referenceType: 'BILL',
          referenceId: bill.id,
          transaction,
        });
      }

      return {
        bill: await Bill.findByPk(bill.id, { include: [{ model: ItemSale, as: 'items' }], transaction }),
        replayed: false,
      };
    });
  },

  /**
   * Approves a PENDING bill, consumes its active allocations, records the
   * original SALES/OUT ledger movements, and allocates outbound quantities
   * across FIFO receipt batches (recording any excess as UNMATCHED so receipt
   * batches never go negative while aggregate stock reflects the full sale).
   */
  async approve({ billId, userId = null, negativeStockAckToken = null }) {
    return sequelize.transaction(async (transaction) => {
      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new LifecycleError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'PENDING') throw new LifecycleError(`Bill is already ${bill.status}`, 409, 'BILL_NOT_PENDING');

      const [items, allocations] = await Promise.all([
        ItemSale.findAll({ where: { bill_id: bill.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE }),
        BillAllocation.findAll({ where: { bill_id: bill.id, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE }),
      ]);
      if (!items.length || !allocations.length) {
        throw new LifecycleError('Pending bill has no active allocations', 409, 'ALLOCATION_MISSING');
      }

      const allocationByLine = new Map();
      allocations.forEach((allocation) => {
        allocationByLine.set(
          allocation.item_sale_id,
          roundQty((allocationByLine.get(allocation.item_sale_id) || 0) + Number(allocation.quantity)),
        );
      });
      if (
        allocations.length !== items.length
        || items.some((item) => roundQty(allocationByLine.get(item.id) || 0) !== roundQty(item.quantity))
      ) {
        throw new LifecycleError('Bill items and active allocations are inconsistent', 409, 'ALLOCATION_INCONSISTENT');
      }

      const productIds = [...new Set(allocations.map((allocation) => Number(allocation.fk_id)))];
      const lockedProducts = await lockProducts(productIds, transaction);
      const productById = new Map(lockedProducts.map((p) => [p.id, p]));

      // Recheck live stock under lock, excluding this bill's own ACTIVE allocation so we never double-count
      const balances = await InventoryCoreService.getBalances(
        productIds.map((id) => ({ item_type: INVENTORY_TYPE, fk_id: id })),
        transaction,
      );
      const billReqByProd = new Map();
      for (const item of items) {
        billReqByProd.set(item.product_id, addQty(billReqByProd.get(item.product_id) || 0, item.quantity));
      }
      const liveShortages = [];
      for (const [productId, reqQty] of billReqByProd.entries()) {
        const bal = balances.get(`${INVENTORY_TYPE}:${productId}`) || { owned: 0, reserved: 0, available: 0 };
        const otherReserved = Math.max(0, subQty(bal.reserved, reqQty));
        const availableForThisBill = subQty(bal.owned, otherReserved);
        const resultingOwned = subQty(bal.owned, reqQty);
        const resultingAvailable = subQty(availableForThisBill, reqQty);
        if (resultingOwned < 0 || resultingAvailable < 0) {
          const prod = productById.get(productId);
          liveShortages.push({
            product_id: productId,
            sku: prod?.sku,
            variant_id: prod?.variant_id,
            product_name: prod?.name,
            owned_qty: bal.owned,
            other_reserved_qty: otherReserved,
            available_qty: availableForThisBill,
            requested_qty: reqQty,
            resulting_owned_qty: resultingOwned,
            resulting_qty: Math.min(resultingOwned, resultingAvailable),
          });
        }
      }

      if (liveShortages.length > 0) {
        const ackParams = {
          actorId: userId,
          operation: 'APPROVE_NEGATIVE_BILL',
          targetId: bill.id,
          items: [...billReqByProd.entries()].map(([id, qty]) => ({ item_type: INVENTORY_TYPE, fk_id: id, qty })),
          shortages: liveShortages,
        };
        const check = verifyNegativeStockAckToken(negativeStockAckToken, ackParams);
        if (!check.valid) {
          const fresh = createNegativeStockAckToken(ackParams);
          throw new LifecycleError(
            'NEGATIVE SALE NOTICE: Approving this bill will result in negative stock. Confirmation is required.',
            409,
            'NEGATIVE_STOCK_CONFIRMATION_REQUIRED',
            {
              reason: check.reason,
              shortages: liveShortages,
              negative_stock_ack_token: fresh.token,
              negative_stock_ack_expires_at: fresh.expiresAt,
            },
          );
        }
      }

      const movements = await Stock.bulkCreate(
        items.map((item) => {
          const prod = productById.get(Number(item.product_id));
          return {
            item_type: INVENTORY_TYPE,
            fk_id: item.product_id,
            sku: item.sku || prod?.sku,
            variant_id: item.variant_id || prod?.variant_id,
            item_name: item.product_name || prod?.name,
            batch_number: bill.bill_number,
            bill_id: bill.id,
            item_sale_id: item.id,
            sales_effect: 'ORIGINAL',
            qty: roundQty(item.quantity),
            unit: prod?.unit || 'pcs',
            cost: roundMoney(prod?.cost ?? item.unit_price ?? 0),
            date: new Date().toISOString().slice(0, 10),
            movement_type: 'OUT',
            source: 'SALES',
            description: `Finalized sale from Bill ${bill.bill_number}`,
            status: 'ACTIVE',
            createdBy: userId,
          };
        }),
        { transaction, returning: true, validate: true },
      );

      // Allocate each outbound sale movement across FIFO receipt batches + UNMATCHED
      for (const movement of movements) {
        const prod = productById.get(Number(movement.fk_id));
        await InventoryCoreService.allocateOutboundStockRecord(movement, {
          fallbackCost: roundMoney(prod?.cost ?? movement.cost ?? 0),
          transaction,
        });
      }

      await BillAllocation.update(
        { status: 'CONSUMED', consumed_at: new Date(), updated_by: userId },
        { where: { id: allocations.map((allocation) => allocation.id) }, transaction },
      );
      await bill.update(
        {
          status: 'COMPLETED',
          updated_by: userId,
        },
        { transaction },
      );
      await refreshCurrentValueBulk(movements, { transaction });

      return { bill, movements };
    });
  },

  async edit({ billId, body, userId = null }) {
    return sequelize.transaction(async (transaction) => {
      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new LifecycleError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'PENDING') throw new LifecycleError('Only PENDING bills can be edited', 409, 'BILL_NOT_PENDING');

      const [existingItems, activeAllocations] = await Promise.all([
        ItemSale.findAll({ where: { bill_id: bill.id }, transaction, lock: transaction.LOCK.UPDATE }),
        BillAllocation.findAll({ where: { bill_id: bill.id, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE }),
      ]);
      const existingById = new Map(existingItems.map((item) => [item.id, item]));
      const allocationByLine = new Map(activeAllocations.map((allocation) => [allocation.item_sale_id, allocation]));
      if (
        activeAllocations.length !== existingItems.length
        || existingItems.some((item) => roundQty(allocationByLine.get(item.id)?.quantity || 0) !== roundQty(item.quantity))
      ) {
        throw new LifecycleError('Pending bill items and active allocations are inconsistent', 409, 'ALLOCATION_INCONSISTENT');
      }

      const deletes = [...new Set((Array.isArray(body.itemsToDelete) ? body.itemsToDelete : []).map(Number))];
      const rawUpdates = Array.isArray(body.itemsToUpdate) ? body.itemsToUpdate : [];
      const rawCreates = Array.isArray(body.itemsToCreate) ? body.itemsToCreate : [];
      for (const id of deletes) if (!existingById.has(id)) throw new LifecycleError('A bill line does not belong to this bill', 400, 'INVALID_BILL_LINE');
      for (const raw of rawUpdates) if (!existingById.has(Number(raw.id))) throw new LifecycleError('A bill line does not belong to this bill', 400, 'INVALID_BILL_LINE');
      if (new Set(rawUpdates.map((raw) => Number(raw.id))).size !== rawUpdates.length) {
        throw new LifecycleError('A bill line may only be updated once');
      }

      const updatedLines = rawUpdates.length ? await resolveBillLines(rawUpdates, transaction) : [];
      const createdLines = rawCreates.length ? await resolveBillLines(rawCreates, transaction) : [];
      const updatedById = new Map(rawUpdates.map((raw, index) => [Number(raw.id), updatedLines[index]]));
      const unchanged = existingItems
        .filter((item) => !deletes.includes(item.id) && !updatedById.has(item.id))
        .map((item) => ({
          product_id: item.product_id,
          product_name: item.product_name,
          sku: item.sku,
          variant_id: item.variant_id,
          quantity: roundQty(item.quantity),
          unit_price: roundMoney(item.unit_price),
          discount_percent: Number(item.discount_percent || 0),
          subtotal: roundMoney(item.subtotal),
        }));
      const desiredLines = [...unchanged, ...updatedLines, ...createdLines];
      if (!desiredLines.length) throw new LifecycleError('A bill must contain at least one line');

      const oldProductIds = activeAllocations.map((allocation) => Number(allocation.fk_id));
      const newRequirements = requirementsFromLines(desiredLines);
      const allProductIds = [...new Set([...oldProductIds, ...newRequirements.keys()])];
      const lockedProducts = await lockProducts(allProductIds, transaction);
      const productById = new Map(lockedProducts.map((p) => [Number(p.id), p]));

      // Check live availability excluding this bill's own existing ACTIVE allocations
      const oldBillReqByProd = new Map();
      for (const allocation of activeAllocations) {
        const pid = Number(allocation.fk_id);
        oldBillReqByProd.set(pid, addQty(oldBillReqByProd.get(pid) || 0, allocation.quantity));
      }
      const balances = await InventoryCoreService.getBalances(
        [...newRequirements.keys()].map((id) => ({ item_type: INVENTORY_TYPE, fk_id: id })),
        transaction,
      );
      const shortages = [];
      for (const [productId, reqQty] of newRequirements.entries()) {
        const bal = balances.get(`${INVENTORY_TYPE}:${productId}`) || { owned: 0, reserved: 0, available: 0 };
        const otherReserved = Math.max(0, subQty(bal.reserved, oldBillReqByProd.get(productId) || 0));
        const availableForThisBill = subQty(bal.owned, otherReserved);
        const resulting = subQty(availableForThisBill, reqQty);
        if (resulting < 0) {
          const prod = productById.get(Number(productId));
          const lineMeta = desiredLines.find((l) => Number(l.product_id) === Number(productId));
          shortages.push({
            product_id: productId,
            sku: prod?.sku || lineMeta?.sku,
            variant_id: prod?.variant_id || lineMeta?.variant_id,
            product_name: prod?.name || lineMeta?.product_name,
            available_qty: availableForThisBill,
            requested_qty: reqQty,
            resulting_qty: resulting,
          });
        }
      }
      if (shortages.length > 0) {
        const ackParams = {
          actorId: userId,
          operation: 'EDIT_PENDING_BILL',
          targetId: bill.id,
          items: [...newRequirements.entries()].map(([id, qty]) => ({ item_type: INVENTORY_TYPE, fk_id: id, qty })),
          shortages,
        };
        const check = verifyNegativeStockAckToken(body.negative_stock_ack_token, ackParams);
        if (!check.valid) {
          const fresh = createNegativeStockAckToken(ackParams);
          throw new LifecycleError(
            'NEGATIVE SALE NOTICE: Editing this bill will result in negative stock. Confirmation is required.',
            409,
            'NEGATIVE_STOCK_CONFIRMATION_REQUIRED',
            {
              reason: check.reason,
              shortages,
              negative_stock_ack_token: fresh.token,
              negative_stock_ack_expires_at: fresh.expiresAt,
            },
          );
        }
      }

      const changingLineIds = rawUpdates.map((raw) => Number(raw.id));
      const allocationsToRelease = activeAllocations.filter(
        (allocation) => deletes.includes(allocation.item_sale_id) || changingLineIds.includes(allocation.item_sale_id),
      );
      if (allocationsToRelease.length) {
        await BillAllocation.update(
          { status: 'RELEASED', released_at: new Date(), updated_by: userId },
          { where: { id: allocationsToRelease.map((allocation) => allocation.id) }, transaction },
        );
      }
      if (deletes.length) await ItemSale.destroy({ where: { id: deletes, bill_id: bill.id }, transaction });

      const updatedRows = [];
      for (const raw of rawUpdates) {
        const item = existingById.get(Number(raw.id));
        const { unit: _u, catalog_cost: _c, ...line } = updatedById.get(item.id);
        await item.update(line, { transaction });
        updatedRows.push(item);
      }
      const createdRows = createdLines.length
        ? await ItemSale.bulkCreate(
            createdLines.map(({ unit: _u, catalog_cost: _c, ...line }) => ({ ...line, bill_id: bill.id })),
            { transaction, returning: true },
          )
        : [];
      const allocationRows = [...updatedRows, ...createdRows].map((item) => ({
        bill_id: bill.id,
        item_sale_id: item.id,
        item_type: INVENTORY_TYPE,
        fk_id: item.product_id,
        sku: item.sku,
        variant_id: item.variant_id,
        quantity: item.quantity,
        status: 'ACTIVE',
        created_by: userId,
      }));
      if (allocationRows.length) await BillAllocation.bulkCreate(allocationRows, { transaction });

      const totals = billTotals(desiredLines, body.discount_percent ?? bill.discount_percent);
      const nextPaymentStatus = body.payment_status !== undefined
        ? normalizePaymentStatus(body.payment_status, bill.payment_status || 'UNPAID')
        : bill.payment_status;
      await bill.update({ ...totals, payment_status: nextPaymentStatus, updated_by: userId }, { transaction });
      return Bill.findByPk(bill.id, { include: [{ model: ItemSale, as: 'items' }], transaction });
    });
  },

  async updatePaymentStatus({ billId, paymentStatus, userId = null }) {
    const nextPaymentStatus = normalizePaymentStatus(paymentStatus, '');
    if (!nextPaymentStatus) {
      throw new LifecycleError('payment_status is required', 400, 'INVALID_PAYMENT_STATUS');
    }
    return sequelize.transaction(async (transaction) => {
      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new LifecycleError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (['REJECTED', 'CANCELLED'].includes(String(bill.status || '').toUpperCase())) {
        throw new LifecycleError(`Cannot update payment status of a ${bill.status} bill`, 409, 'BILL_TERMINAL_STATUS');
      }
      await bill.update({ payment_status: nextPaymentStatus, updated_by: userId }, { transaction });
      return Bill.findByPk(bill.id, { include: [{ model: ItemSale, as: 'items' }], transaction });
    });
  },

  async release({ billId, targetStatus, userId = null }) {
    if (!['CANCELLED', 'REJECTED'].includes(targetStatus)) throw new LifecycleError('Invalid terminal status');
    return sequelize.transaction(async (transaction) => {
      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new LifecycleError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'PENDING') throw new LifecycleError(`Bill is already ${bill.status}`, 409, 'BILL_NOT_PENDING');
      const allocations = await BillAllocation.findAll({ where: { bill_id: bill.id, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE });
      const productIds = [...new Set(allocations.map((allocation) => Number(allocation.fk_id)))];
      if (productIds.length) {
        await lockProducts(productIds, transaction);
        await BillAllocation.update(
          { status: 'RELEASED', released_at: new Date(), updated_by: userId },
          { where: { id: allocations.map((allocation) => allocation.id) }, transaction },
        );
      }
      await bill.update(
        {
          status: targetStatus,
          updated_by: userId,
          ...(targetStatus === 'REJECTED' ? { rejected_by: userId, rejected_at: new Date() } : {}),
        },
        { transaction },
      );
      return bill;
    });
  },
};

export default BillLifecycleService;
