import { Bill } from '../models/bill.model.js';
import { ItemSale } from '../models/item-sale.model.js';
import { Product } from '../models/product.model.js';
import sequelize from '../config/db.js';

async function attachMemoUnitsToBills(billsOrBill) {
  const list = Array.isArray(billsOrBill) ? billsOrBill : [billsOrBill];
  const productIds = new Set();
  const billIds = [];
  for (const b of list) {
    if (b?.id) billIds.push(Number(b.id));
    for (const it of b?.items || []) {
      const pid = Number(it.product_id);
      if (Number.isInteger(pid) && pid > 0) productIds.add(pid);
    }
  }
  if (!productIds.size && !billIds.length) return billsOrBill;

  const products = productIds.size
    ? await Product.findAll({
        where: { id: [...productIds] },
        attributes: ['id', 'memo_unit', 'variant_no'],
        paranoid: false,
        raw: true,
      })
    : [];
  const byId = new Map(products.map((p) => [Number(p.id), p]));

  // Derive negative-sale status from ledger UNMATCHED batch allocations (never stored on bills).
  const negativeBillIds = new Set();
  if (billIds.length) {
    const [negRows] = await sequelize.query(
      `SELECT DISTINCT s.bill_id
       FROM stock_batch_allocations a
       JOIN stock_records s ON s.id = a.outbound_stock_record_id
       WHERE s.bill_id IN (:billIds)
         AND a.allocation_type = 'UNMATCHED'
         AND a.status = 'ACTIVE'
         AND s.status = 'ACTIVE'
         AND s."deletedAt" IS NULL`,
      { replacements: { billIds } },
    );
    for (const r of negRows) negativeBillIds.add(Number(r.bill_id));
  }

  const mapBill = (b) => {
    if (!b) return b;
    const plain = b.toJSON ? b.toJSON() : { ...b };
    const derivedNegative = negativeBillIds.has(Number(plain.id));
    plain.is_negative_sale = derivedNegative;
    plain.has_negative_sale = derivedNegative;
    if (Array.isArray(plain.items)) {
      plain.items = plain.items.map((it) => {
        const prod = byId.get(Number(it.product_id));
        return {
          ...it,
          memo_unit: it.memo_unit ?? prod?.memo_unit ?? null,
          variant_no: it.variant_no ?? prod?.variant_no ?? 0,
        };
      });
    }
    return plain;
  };

  return Array.isArray(billsOrBill) ? list.map(mapBill) : mapBill(billsOrBill);
}

const BillRepo = {
  createBill: async (data) => {
    try {
      const rec = await Bill.create(data);
      return { success: true, data: rec, message: 'Bill created' };
    } catch (err) {
      return { success: false, message: err.message };
    }
  },

  // Create a bill and its items in a single transaction.
  // payload: { bill: { ... }, items: [ { name, qty, cost, mrp, weight, unit, ... } ] }
  createBillWithItems: async (payload) => {
    const { bill = {}, items = [] } = payload || {};
    const t = await sequelize.transaction();
    try {
      const billRec = await Bill.create(bill, { transaction: t });
      // attach bill_id to each item and ensure types are ok
      const itemsToCreate = items.map((it) => ({ ...it, bill_id: billRec.id }));
      await ItemSale.bulkCreate(itemsToCreate, { transaction: t });
      await t.commit();
      return { success: true, data: { bill: billRec }, message: 'Bill and items created' };
    } catch (err) {
      await t.rollback();
      return { success: false, message: err.message };
    }
  },

  getAll: async ({ page = 1, limit = 50 } = {}) => {
    try {
      const offset = (page - 1) * limit;
      const { rows: data, count: total } = await Bill.findAndCountAll({ 
        limit, 
        offset, 
        order: [['createdAt', 'DESC']],
        include: [{ 
          model: ItemSale, 
          as: 'items',
          attributes: ['id', 'product_id', 'product_name', 'sku', 'variant_id', 'quantity', 'unit_price', 'subtotal', 'discount_percent']
        }],
        // Add subQuery: false to optimize COUNT query with includes
        subQuery: false,
        distinct: true
      });
      const enriched = await attachMemoUnitsToBills(data);
      return { success: true, data: enriched, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
    } catch (err) {
      return { success: false, message: err.message };
    }
  },

  getById: async (id) => {
    try {
      const rec = await Bill.findByPk(id, { include: [{ model: ItemSale, as: 'items' }] });
      if (!rec) return { success: false, message: 'Bill not found' };
      return { success: true, data: await attachMemoUnitsToBills(rec) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  },

  getByNumber: async (billNumber) => {
    try {
      const rec = await Bill.findOne({ where: { bill_number: billNumber }, include: [{ model: ItemSale, as: 'items' }] });
      if (!rec) return { success: false, message: 'Bill not found' };
      return { success: true, data: await attachMemoUnitsToBills(rec) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  },

  updateBill: async (id, data) => {
    // Enhanced update: supports updating bill fields and items in a single transaction.
    // If `data` contains `itemsToCreate`, `itemsToUpdate`, or `itemsToDelete` arrays,
    // those will be processed. Otherwise behaves like prior update.
    const t = await sequelize.transaction();
    try {
      const rec = await Bill.findByPk(id, { transaction: t });
      if (!rec) {
        await t.rollback();
        return { success: false, message: 'Bill not found' };
      }

      // Extract item operations (optional)
      const itemsToCreate = Array.isArray(data.itemsToCreate) ? data.itemsToCreate : [];
      const itemsToUpdate = Array.isArray(data.itemsToUpdate) ? data.itemsToUpdate : [];
      const itemsToDelete = Array.isArray(data.itemsToDelete) ? data.itemsToDelete : [];

      // Remove item arrays from bill update payload
      const billPayload = { ...data };
      delete billPayload.itemsToCreate;
      delete billPayload.itemsToUpdate;
      delete billPayload.itemsToDelete;

      // Update bill fields if any
      if (Object.keys(billPayload).length > 0) {
        await rec.update(billPayload, { transaction: t });
      }

      // Process deletes
      if (itemsToDelete.length > 0) {
        await ItemSale.destroy({ where: { id: itemsToDelete }, transaction: t });
      }

      // Process updates
      for (const it of itemsToUpdate) {
        if (!it.id) continue;
        const existing = await ItemSale.findByPk(it.id, { transaction: t });
        if (!existing) continue;
        // Only update allowed fields
        const allowed = ['product_id', 'product_name', 'sku', 'variant_id', 'quantity', 'unit_price', 'discount_percent', 'subtotal'];
        const upd = {};
        for (const k of allowed) if (it[k] !== undefined) upd[k] = it[k];
        if (Object.keys(upd).length > 0) await existing.update(upd, { transaction: t });
      }

      // Process creates
      if (itemsToCreate.length > 0) {
        const createRows = itemsToCreate.map((it) => ({ ...it, bill_id: rec.id }));
        await ItemSale.bulkCreate(createRows, { transaction: t });
      }

      await t.commit();
      const updated = await Bill.findByPk(id, { include: [{ model: ItemSale, as: 'items' }] });
      return { success: true, data: updated, message: 'Bill updated' };
    } catch (err) {
      await t.rollback();
      return { success: false, message: err.message };
    }
  },

  // options: { force: boolean, deleted_by: integer }
  deleteBill: async (id, options = {}) => {
    const { force = false, deleted_by = null } = options || {};

    // Quick existence check before starting a transaction to avoid unnecessary rollbacks
    const existing = await Bill.findByPk(id, { paranoid: false });
    if (!existing) return { success: false, message: 'Bill not found' };

    const t = await sequelize.transaction();
    try {
      // Load item rows inside the transaction for consistent reads
      const items = await ItemSale.findAll({ where: { bill_id: id }, transaction: t, paranoid: false });

      // Record who deleted the items (if provided)
      if (deleted_by && items.length) {
        await Promise.all(items.map(i => i.update({ deleted_by }, { transaction: t })));
      }

      // Delete items first. If the affected row count doesn't match the items length, abort.
      if (items.length) {
        const destroyedCount = await ItemSale.destroy({ where: { bill_id: id }, transaction: t, force });
        if (destroyedCount !== items.length) throw new Error(`Failed to delete all item sales (${destroyedCount}/${items.length})`);
      }

      // Set deleted_by on bill (if provided)
      if (deleted_by) await existing.update({ deleted_by }, { transaction: t });

      // Finally delete the bill (soft by default, hard if force)
      await existing.destroy({ transaction: t, force });

      await t.commit();
      return { success: true, message: force ? 'Bill permanently deleted' : 'Bill deleted' };
    } catch (err) {
      await t.rollback();
      return { success: false, message: err.message };
    }
  }
};

export { BillRepo };
