import crypto from 'node:crypto';
import { Op } from 'sequelize';
import sequelize from '../config/db.js';
import { Product } from '../models/product.model.js';
import { Bill } from '../models/bill.model.js';
import { ItemSale } from '../models/item-sale.model.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';
import { BillAllocation } from '../models/bill-allocation.model.js';
import { IdempotencyKey } from '../models/idempotency-key.model.js';
import { lockProductInventory, getProductInventoryBalances } from './productInventory.service.js';

const INVENTORY_TYPE = 'PRODUCT';

class LifecycleError extends Error {
  constructor(message, status = 400, code = 'BILL_LIFECYCLE_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = canonicalize(value[key]);
      return result;
    }, {});
  }
  return value;
};

const requestHash = (payload) => crypto
  .createHash('sha256')
  .update(JSON.stringify(canonicalize(payload)))
  .digest('hex');

const toNumber = (value, field) => {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new LifecycleError(`${field} must be numeric`);
  return number;
};

const inventoryKey = (productId) => `${INVENTORY_TYPE}:${productId}`;

async function lockProducts(productIds, transaction) {
  return lockProductInventory(productIds, transaction);
}

// The Product row is the stable row-level mutex. Ledger and allocation values
// are deliberately recalculated after it is locked; stock_current_values stays
// a cache and is never trusted as availability truth.
async function getInventoryBalances(productIds, transaction) {
  return getProductInventoryBalances(productIds, transaction);
}

function requirementsFromLines(lines) {
  const requirements = new Map();
  for (const line of lines) {
    requirements.set(line.product_id, (requirements.get(line.product_id) || 0) + line.quantity);
  }
  return requirements;
}

function assertAvailability(requirements, balances, lines = []) {
  const shortages = [];
  for (const [productId, requested] of requirements) {
    const balance = balances.get(productId);
    if (!balance || balance.available < requested) {
      const line = lines.find((candidate) => Number(candidate.product_id) === Number(productId));
      shortages.push({
        product_id: productId,
        product_name: line?.product_name || null,
        sku: line?.sku || null,
        variant_id: line?.variant_id || null,
        unit_price: line?.unit_price ?? null,
        requested,
        owned: balance?.owned || 0,
        reserved: balance?.reserved || 0,
        available: balance?.available || 0,
        shortage: requested - (balance?.available || 0),
      });
    }
  }
  if (shortages.length) {
    throw new LifecycleError('Insufficient available stock', 409, 'INSUFFICIENT_AVAILABLE_STOCK', shortages);
  }
}

async function resolveBillLines(rawProducts, transaction) {
  if (!Array.isArray(rawProducts) || !rawProducts.length) {
    throw new LifecycleError('products array is required');
  }
  const variantIds = rawProducts.map((line) => String(line?.variant_id || line?.product_id || '').trim()).filter(Boolean);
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
    if (!product) throw new LifecycleError(`Product not found for line ${index + 1}`);
    const quantity = toNumber(raw.quantity ?? raw.qty, `Line ${index + 1} quantity`);
    if (quantity <= 0) throw new LifecycleError(`Line ${index + 1} quantity must be greater than zero`);
    const unitPrice = raw.unit_price == null ? Number(product.mrp || 0) : toNumber(raw.unit_price, `Line ${index + 1} unit_price`);
    const discountPercent = toNumber(raw.discount_percent ?? 0, `Line ${index + 1} discount_percent`);
    if (discountPercent < 0 || discountPercent > 100) throw new LifecycleError(`Line ${index + 1} discount_percent must be between 0 and 100`);
    const subtotal = Number((quantity * unitPrice * (1 - discountPercent / 100)).toFixed(2));
    return {
      product_id: product.id,
      product_name: product.name,
      sku: product.sku,
      variant_id: product.variant_id,
      quantity,
      unit_price: unitPrice,
      discount_percent: discountPercent,
      subtotal,
      unit: product.unit,
    };
  });
}

function billTotals(lines, billDiscountPercent) {
  const subtotal = Number(lines.reduce((sum, line) => sum + line.subtotal, 0).toFixed(2));
  const discount = toNumber(billDiscountPercent ?? 0, 'discount_percent');
  if (discount < 0 || discount > 100) throw new LifecycleError('discount_percent must be between 0 and 100');
  return { subtotal, discount_percent: discount, total_amount: Number((subtotal * (1 - discount / 100)).toFixed(2)) };
}

async function findIdempotentResult(key, hash, transaction) {
  if (!key) return null;
  const existing = await IdempotencyKey.findOne({
    where: { operation: 'CREATE_BILL', idempotency_key: key },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!existing) return null;
  if (existing.request_hash !== hash) {
    throw new LifecycleError('Idempotency key was already used with a different request', 409, 'IDEMPOTENCY_KEY_REUSED');
  }
  const bill = await Bill.findByPk(existing.bill_id, { include: [{ model: ItemSale, as: 'items' }], transaction });
  if (!bill) throw new LifecycleError('Idempotency record refers to a missing bill', 409, 'IDEMPOTENCY_RECORD_INVALID');
  return bill;
}

const BillLifecycleService = {
  LifecycleError,

  async create({ body, userId = null, idempotencyKey = null }) {
    const fingerprint = idempotencyKey ? requestHash(body) : null;
    const result = await sequelize.transaction(async (transaction) => {
      const replay = await findIdempotentResult(idempotencyKey, fingerprint, transaction);
      if (replay) return { bill: replay, replayed: true };

      const customerName = String(body.customer_name || body.customer || '').trim();
      if (!customerName) throw new LifecycleError('customer_name is required');
      const lines = await resolveBillLines(Array.isArray(body.products) ? body.products : body.items, transaction);
      const requirements = requirementsFromLines(lines); // aggregate only inventory needs; preserve bill lines
      await lockProducts([...requirements.keys()], transaction);
      // A competing request with the same idempotency key may have been in
      // flight while this request waited for the product mutex. Re-read after
      // acquiring that lock so it returns the original bill rather than
      // reaching the unique-key constraint at commit time.
      const replayAfterLock = await findIdempotentResult(idempotencyKey, fingerprint, transaction);
      if (replayAfterLock) return { bill: replayAfterLock, replayed: true };
      const balances = await getInventoryBalances([...requirements.keys()], transaction);
      assertAvailability(requirements, balances, lines);

      const totals = billTotals(lines, body.discount_percent);
      const bill = await Bill.create({
        bill_number: `BILL-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        customer_name: customerName,
        date: body.date ? new Date(body.date) : new Date(),
        ...totals,
        status: 'PENDING',
        payment_status: body.payment_status || 'UNPAID',
        customer_id: body.customer_id || null,
        seller_id: body.seller_id || null,
        created_by: userId,
      }, { transaction });
      const itemRows = await ItemSale.bulkCreate(lines.map((line) => ({ ...line, bill_id: bill.id })), { transaction, returning: true });
      await BillAllocation.bulkCreate(itemRows.map((item) => ({
        bill_id: bill.id,
        item_sale_id: item.id,
        item_type: INVENTORY_TYPE,
        fk_id: item.product_id,
        sku: item.sku,
        variant_id: item.variant_id,
        quantity: item.quantity,
        status: 'ACTIVE',
        created_by: userId,
      })), { transaction });
      if (idempotencyKey) {
        await IdempotencyKey.create({ operation: 'CREATE_BILL', idempotency_key: idempotencyKey, request_hash: fingerprint, bill_id: bill.id }, { transaction });
      }
      return { bill: await Bill.findByPk(bill.id, { include: [{ model: ItemSale, as: 'items' }], transaction }), replayed: false };
    });
    return result;
  },

  async approve({ billId, userId = null }) {
    const result = await sequelize.transaction(async (transaction) => {
      const bill = await Bill.findByPk(billId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!bill) throw new LifecycleError('Bill not found', 404, 'BILL_NOT_FOUND');
      if (bill.status !== 'PENDING') throw new LifecycleError(`Bill is already ${bill.status}`, 409, 'BILL_NOT_PENDING');

      const [items, allocations] = await Promise.all([
        ItemSale.findAll({ where: { bill_id: bill.id }, transaction, lock: transaction.LOCK.UPDATE }),
        BillAllocation.findAll({ where: { bill_id: bill.id, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE }),
      ]);
      if (!items.length || !allocations.length) throw new LifecycleError('Pending bill has no active allocations', 409, 'ALLOCATION_MISSING');
      const allocationByLine = new Map();
      allocations.forEach((allocation) => allocationByLine.set(allocation.item_sale_id, (allocationByLine.get(allocation.item_sale_id) || 0) + Number(allocation.quantity)));
      if (allocations.length !== items.length || items.some((item) => Number(allocationByLine.get(item.id) || 0) !== Number(item.quantity))) {
        throw new LifecycleError('Bill items and active allocations are inconsistent', 409, 'ALLOCATION_INCONSISTENT');
      }
      const productIds = [...new Set(allocations.map((allocation) => allocation.fk_id))];
      await lockProducts(productIds, transaction);
      const balances = await getInventoryBalances(productIds, transaction);
      const uncoveredAllocations = [...balances.values()].filter((balance) => balance.owned < balance.reserved);
      if (uncoveredAllocations.length) {
        throw new LifecycleError(
          'Inventory allocation integrity violation: active allocations exceed owned stock',
          409,
          'INVENTORY_INTEGRITY_ERROR',
          uncoveredAllocations,
        );
      }

      const movements = await Stock.bulkCreate(items.map((item) => ({
        item_type: INVENTORY_TYPE,
        fk_id: item.product_id,
        sku: item.sku,
        variant_id: item.variant_id,
        item_name: item.product_name,
        batch_number: bill.bill_number,
        bill_id: bill.id,
        item_sale_id: item.id,
        sales_effect: 'ORIGINAL',
        qty: item.quantity,
        unit: null,
        cost: Number(item.unit_price || 0),
        date: new Date().toISOString().slice(0, 10),
        movement_type: 'OUT',
        source: 'SALES',
        description: `Finalized sale from Bill ${bill.bill_number}`,
        status: 'ACTIVE',
        createdBy: userId,
      })), { transaction, returning: true, validate: true });
      await BillAllocation.update({ status: 'CONSUMED', consumed_at: new Date(), updated_by: userId }, { where: { id: allocations.map((allocation) => allocation.id) }, transaction });
      await bill.update({ status: 'COMPLETED', updated_by: userId }, { transaction });
      return { bill, movements };
    });
    await refreshCurrentValueBulk(result.movements).catch((error) => console.error('[BillLifecycle] current-value refresh failed:', error.message));
    return result;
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
      if (activeAllocations.length !== existingItems.length || existingItems.some((item) => Number(allocationByLine.get(item.id)?.quantity || 0) !== Number(item.quantity))) {
        throw new LifecycleError('Pending bill items and active allocations are inconsistent', 409, 'ALLOCATION_INCONSISTENT');
      }
      const deletes = [...new Set((Array.isArray(body.itemsToDelete) ? body.itemsToDelete : []).map(Number))];
      const rawUpdates = Array.isArray(body.itemsToUpdate) ? body.itemsToUpdate : [];
      const rawCreates = Array.isArray(body.itemsToCreate) ? body.itemsToCreate : [];
      for (const id of deletes) if (!existingById.has(id)) throw new LifecycleError('A bill line does not belong to this bill', 400, 'INVALID_BILL_LINE');
      for (const raw of rawUpdates) if (!existingById.has(Number(raw.id))) throw new LifecycleError('A bill line does not belong to this bill', 400, 'INVALID_BILL_LINE');
      if (new Set(rawUpdates.map((raw) => Number(raw.id))).size !== rawUpdates.length) throw new LifecycleError('A bill line may only be updated once');

      const updatedLines = await resolveBillLines(rawUpdates, transaction);
      const createdLines = await resolveBillLines(rawCreates, transaction).catch((error) => rawCreates.length ? Promise.reject(error) : []);
      const updatedById = new Map(rawUpdates.map((raw, index) => [Number(raw.id), updatedLines[index]]));
      const unchanged = existingItems
        .filter((item) => !deletes.includes(item.id) && !updatedById.has(item.id))
        .map((item) => ({ product_id: item.product_id, product_name: item.product_name, sku: item.sku, variant_id: item.variant_id, quantity: Number(item.quantity), unit_price: Number(item.unit_price), discount_percent: Number(item.discount_percent || 0), subtotal: Number(item.subtotal) }));
      const desiredLines = [...unchanged, ...updatedLines, ...createdLines];
      if (!desiredLines.length) throw new LifecycleError('A bill must contain at least one line');

      const oldRequirements = new Map();
      activeAllocations.forEach((allocation) => oldRequirements.set(allocation.fk_id, (oldRequirements.get(allocation.fk_id) || 0) + Number(allocation.quantity)));
      const newRequirements = requirementsFromLines(desiredLines);
      const allProductIds = [...new Set([...oldRequirements.keys(), ...newRequirements.keys()])];
      await lockProducts(allProductIds, transaction);
      const balances = await getInventoryBalances(allProductIds, transaction);
      const shortages = [];
      for (const [productId, requested] of newRequirements) {
        const balance = balances.get(productId);
        // The bill's own current reservation is available to be reconciled.
        const editableAvailable = balance.available + (oldRequirements.get(productId) || 0);
        if (editableAvailable < requested) shortages.push({ product_id: productId, requested, available: editableAvailable, shortage: requested - editableAvailable });
      }
      if (shortages.length) throw new LifecycleError('Insufficient available stock for pending bill edit', 409, 'INSUFFICIENT_AVAILABLE_STOCK', shortages);

      const changingLineIds = rawUpdates.map((raw) => Number(raw.id));
      const allocationsToRelease = activeAllocations.filter((allocation) => deletes.includes(allocation.item_sale_id) || changingLineIds.includes(allocation.item_sale_id));
      if (allocationsToRelease.length) {
        await BillAllocation.update({ status: 'RELEASED', released_at: new Date(), updated_by: userId }, { where: { id: allocationsToRelease.map((allocation) => allocation.id) }, transaction });
      }
      if (deletes.length) await ItemSale.destroy({ where: { id: deletes, bill_id: bill.id }, transaction });

      const updatedRows = [];
      for (const raw of rawUpdates) {
        const item = existingById.get(Number(raw.id));
        const line = updatedById.get(item.id);
        await item.update(line, { transaction });
        updatedRows.push(item);
      }
      const createdRows = createdLines.length ? await ItemSale.bulkCreate(createdLines.map((line) => ({ ...line, bill_id: bill.id })), { transaction, returning: true }) : [];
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
      await bill.update({ ...totals, updated_by: userId }, { transaction });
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
      const productIds = [...new Set(allocations.map((allocation) => allocation.fk_id))];
      if (productIds.length) {
        await lockProducts(productIds, transaction);
        await BillAllocation.update({ status: 'RELEASED', released_at: new Date(), updated_by: userId }, { where: { id: allocations.map((allocation) => allocation.id) }, transaction });
      }
      await bill.update({ status: targetStatus, updated_by: userId }, { transaction });
      return bill;
    });
  },
};

export default BillLifecycleService;
