import sequelize from '../config/db.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import { roundQty, roundMoney } from '../core/precision.js';

const INVENTORY_STATUSES = new Set([
  'IN_STOCK',
  'FULLY_ALLOCATED',
  'OUT_OF_STOCK',
  'NEGATIVE_STOCK',
  'INTEGRITY_ERROR',
]);

const number = (value) => Number(value || 0);

const normalizeRow = (row) => ({
  productId: number(row.productId),
  inventoryKey: `PRODUCT:${row.productId}`,
  variantNo: Number.isInteger(Number(row.variantNo)) ? Number(row.variantNo) : 0,
  variantId: row.variantId,
  sku: row.sku,
  productName: row.productName,
  unit: row.unit,
  currentPrice: roundMoney(row.currentPrice),
  ownedQuantity: roundQty(row.ownedQuantity),
  reservedQuantity: roundQty(row.reservedQuantity),
  availableQuantity: roundQty(row.availableQuantity),
  inventoryStatus: row.inventoryStatus,
});

// Authoritative read-only snapshot of stock_records and bill_allocations.
// Negative aggregate inventory (owned < 0 or available < 0) is a legitimate
// operational state ('NEGATIVE_STOCK'), never clamped to zero and never
// misclassified as INTEGRITY_ERROR (which is reserved for impossible negative
// reservations).
const snapshotSql = `
  WITH owned AS (
    SELECT fk_id,
      COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned_quantity
    FROM stock_records
    WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND "deletedAt" IS NULL
    GROUP BY fk_id
  ), reserved AS (
    SELECT fk_id, COALESCE(SUM(quantity), 0) AS reserved_quantity
    FROM bill_allocations
    WHERE item_type = 'PRODUCT' AND status = 'ACTIVE'
    GROUP BY fk_id
  ), snapshot AS (
    SELECT
      p.id AS "productId",
      p.variant_no AS "variantNo",
      p.variant_id AS "variantId",
      p.sku AS "sku",
      p.name AS "productName",
      p.unit AS "unit",
      p.memo_unit AS "memoUnit",
      p.memo_capacity AS "memoCapacity",
      p.mrp AS "currentPrice",
      COALESCE(owned.owned_quantity, 0) AS "ownedQuantity",
      COALESCE(reserved.reserved_quantity, 0) AS "reservedQuantity",
      COALESCE(owned.owned_quantity, 0) - COALESCE(reserved.reserved_quantity, 0) AS "availableQuantity",
      CASE
        WHEN COALESCE(reserved.reserved_quantity, 0) < 0
          THEN 'INTEGRITY_ERROR'
        WHEN (COALESCE(owned.owned_quantity, 0) - COALESCE(reserved.reserved_quantity, 0)) < 0
          OR COALESCE(owned.owned_quantity, 0) < 0
          THEN 'NEGATIVE_STOCK'
        WHEN (COALESCE(owned.owned_quantity, 0) - COALESCE(reserved.reserved_quantity, 0)) > 0
          THEN 'IN_STOCK'
        WHEN COALESCE(owned.owned_quantity, 0) > 0
          AND COALESCE(reserved.reserved_quantity, 0) = COALESCE(owned.owned_quantity, 0)
          THEN 'FULLY_ALLOCATED'
        ELSE 'OUT_OF_STOCK'
      END AS "inventoryStatus"
    FROM product p
    LEFT JOIN owned ON owned.fk_id = p.id
    LEFT JOIN reserved ON reserved.fk_id = p.id
    WHERE p.status = 'ACTIVE' AND p.deleted_at IS NULL
      /* PRODUCT_FILTER */
      AND (:search IS NULL OR p.name ILIKE :search OR p.sku ILIKE :search
        OR p.variant_id ILIKE :search OR CAST(p.id AS TEXT) ILIKE :search)
  )
  SELECT snapshot.*, COUNT(*) OVER() AS "totalCount"
  FROM snapshot
  WHERE (:inventoryStatus IS NULL OR "inventoryStatus" = :inventoryStatus)
  ORDER BY "sku" ASC, "variantNo" ASC, "productId" ASC
  LIMIT :limit OFFSET :offset
`;

const getSnapshotRows = async ({ page = 1, limit = 20, search, inventoryStatus, productId = null, productIds = null }) => {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const cleanSearch = String(search || '').trim();
  const cleanStatus = String(inventoryStatus || '').trim().toUpperCase();
  if (cleanStatus && !INVENTORY_STATUSES.has(cleanStatus)) {
    const error = new Error('Invalid inventory status filter');
    error.status = 400;
    error.code = 'INVALID_INVENTORY_STATUS';
    throw error;
  }
  const ids = [...new Set((productIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const productFilter = ids.length
    ? 'AND p.id IN (:productIds)'
    : productId ? 'AND p.id = :productId' : '';
  const rows = await sequelize.query(snapshotSql.replace('/* PRODUCT_FILTER */', productFilter), {
    replacements: {
      ...(ids.length ? { productIds: ids } : productId ? { productId: Number(productId) } : {}),
      search: cleanSearch ? `%${cleanSearch}%` : null,
      inventoryStatus: cleanStatus || null,
      limit: safeLimit,
      offset: (safePage - 1) * safeLimit,
    },
    type: sequelize.QueryTypes.SELECT,
  });
  return { rows, page: safePage, limit: safeLimit };
};

const CurrentInventoryService = {
  async getCurrentInventory(filters = {}) {
    const { rows, page, limit } = await getSnapshotRows(filters);
    const total = rows.length ? number(rows[0].totalCount) : 0;
    return {
      items: rows.map(normalizeRow),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  },

  async getCurrentInventoryItem(productId) {
    const id = Number(productId);
    if (!Number.isInteger(id) || id <= 0) {
      const error = new Error('Invalid product id');
      error.status = 400;
      error.code = 'INVALID_PRODUCT_ID';
      throw error;
    }
    const { rows } = await getSnapshotRows({ productId: id, limit: 1 });
    if (!rows.length) {
      const error = new Error('Active product not found');
      error.status = 404;
      error.code = 'PRODUCT_NOT_FOUND';
      throw error;
    }
    return normalizeRow(rows[0]);
  },

  async getCurrentInventoryByProductIds(productIds) {
    const { rows } = await getSnapshotRows({ productIds, limit: 1000 });
    return rows.map(normalizeRow);
  },

  async getSourceBatches({ itemType, fkId }) {
    return InventoryCoreService.getAvailableBatches({ itemType, fkId });
  },

  async getSkuAvailabilityGroups({ search } = {}) {
    const { rows } = await getSnapshotRows({ search, limit: 1000 });
    const groups = new Map();
    rows.map(normalizeRow).forEach((item) => {
      const key = `${item.sku}\u0000${item.productName}`;
      const group = groups.get(key) || {
        sku: item.sku,
        productName: item.productName,
        unit: item.unit,
        productIds: [],
        availableQuantity: 0,
        inventoryStatus: 'IN_STOCK',
        availabilityScope: 'AGGREGATED_VARIANTS',
      };
      group.productIds.push(item.productId);
      if (!group.unit && item.unit) group.unit = item.unit;
      group.availableQuantity = roundQty(group.availableQuantity + item.availableQuantity);
      if (item.inventoryStatus === 'INTEGRITY_ERROR') group.inventoryStatus = 'INTEGRITY_ERROR';
      groups.set(key, group);
    });
    for (const group of groups.values()) {
      if (group.inventoryStatus !== 'INTEGRITY_ERROR') {
        if (group.availableQuantity < 0) group.inventoryStatus = 'NEGATIVE_STOCK';
        else if (group.availableQuantity > 0) group.inventoryStatus = 'IN_STOCK';
        else group.inventoryStatus = 'OUT_OF_STOCK';
      }
    }
    return [...groups.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  },

  async getCurrentMaterialInventoryByIds(materialIds) {
    const ids = [...new Set((materialIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (!ids.length) return [];
    const rows = await sequelize.query(`
      WITH owned AS (
        SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned_quantity
        FROM stock_records
        WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND "deletedAt" IS NULL
        GROUP BY fk_id
      )
      SELECT m.id AS "materialId", m.variant_no AS "variantNo", m.variant_id AS "variantId", m.sku AS "sku", m.name AS "materialName", m.unit AS "unit", m.memo_unit AS "memoUnit", m.memo_capacity AS "memoCapacity",
        COALESCE(owned.owned_quantity, 0) AS "ownedQuantity",
        COALESCE(owned.owned_quantity, 0) AS "availableQuantity",
        CASE WHEN COALESCE(owned.owned_quantity, 0) > 0 THEN 'IN_STOCK'
             WHEN COALESCE(owned.owned_quantity, 0) = 0 THEN 'OUT_OF_STOCK'
             ELSE 'NEGATIVE_STOCK' END AS "inventoryStatus"
      FROM material m
      LEFT JOIN owned ON owned.fk_id = m.id
      WHERE m.status = 'ACTIVE' AND m.deleted_at IS NULL AND m.id IN (:materialIds)
      ORDER BY m.sku ASC, m.variant_no ASC, m.id ASC
    `, { replacements: { materialIds: ids }, type: sequelize.QueryTypes.SELECT });
    return rows.map((row) => ({
      materialId: number(row.materialId),
      inventoryKey: `MATERIAL:${row.materialId}`,
      variantNo: Number.isInteger(Number(row.variantNo)) ? Number(row.variantNo) : 0,
      variantId: row.variantId,
      sku: row.sku,
      materialName: row.materialName,
      unit: row.unit,
      memoUnit: row.memoUnit ?? null,
      memoCapacity: row.memoCapacity ?? null,
      ownedQuantity: roundQty(row.ownedQuantity),
      reservedQuantity: 0,
      availableQuantity: roundQty(row.availableQuantity),
      inventoryStatus: row.inventoryStatus,
    }));
  },

  async getMaterialSkuGroups({ search } = {}) {
    const cleanSearch = String(search || '').trim();
    const rows = await sequelize.query(`
      WITH owned AS (
        SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned_quantity
        FROM stock_records
        WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND "deletedAt" IS NULL
        GROUP BY fk_id
      )
      SELECT m.id AS "materialId", m.sku AS "sku", m.name AS "materialName", m.unit AS "unit",
        COALESCE(owned.owned_quantity, 0) AS "availableQuantity",
        CASE WHEN COALESCE(owned.owned_quantity, 0) > 0 THEN 'IN_STOCK'
             WHEN COALESCE(owned.owned_quantity, 0) = 0 THEN 'OUT_OF_STOCK'
             ELSE 'NEGATIVE_STOCK' END AS "inventoryStatus"
      FROM material m
      LEFT JOIN owned ON owned.fk_id = m.id
      WHERE m.status = 'ACTIVE' AND m.deleted_at IS NULL
        AND (:search IS NULL OR m.name ILIKE :search OR m.sku ILIKE :search OR m.variant_id ILIKE :search)
      ORDER BY m.sku ASC, m.id ASC
      LIMIT 1000
    `, { replacements: { search: cleanSearch ? `%${cleanSearch}%` : null }, type: sequelize.QueryTypes.SELECT });
    const groups = new Map();
    rows.forEach((row) => {
      const key = `${row.sku}\u0000${row.materialName}`;
      const group = groups.get(key) || {
        sku: row.sku,
        materialName: row.materialName,
        unit: row.unit,
        materialIds: [],
        availableQuantity: 0,
        inventoryStatus: 'IN_STOCK',
        availabilityScope: 'AGGREGATED_VARIANTS',
      };
      group.materialIds.push(number(row.materialId));
      group.availableQuantity = roundQty(group.availableQuantity + number(row.availableQuantity));
      groups.set(key, group);
    });
    for (const group of groups.values()) {
      if (group.availableQuantity < 0) group.inventoryStatus = 'NEGATIVE_STOCK';
      else if (group.availableQuantity > 0) group.inventoryStatus = 'IN_STOCK';
      else group.inventoryStatus = 'OUT_OF_STOCK';
    }
    return [...groups.values()];
  },

  async getOperationalWarnings({ role = 'USER' } = {}) {
    const isAdminOrAbove = ['ADMIN', 'SUPER_ADMIN'].includes(String(role || '').toUpperCase());

    const [prodNegRows, matNegRows] = await Promise.all([
      sequelize.query(
        `WITH owned AS (
           SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned_qty
           FROM stock_records
           WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND "deletedAt" IS NULL
           GROUP BY fk_id
         ), reserved AS (
           SELECT fk_id, COALESCE(SUM(quantity), 0) AS reserved_qty
           FROM bill_allocations
           WHERE item_type = 'PRODUCT' AND status = 'ACTIVE'
           GROUP BY fk_id
         )
         SELECT p.id AS "fkId", p.sku, p.variant_no AS "variantNo", p.variant_id AS "variantId", p.name, p.memo_unit AS "memoUnit", p.unit,
                COALESCE(o.owned_qty, 0) AS "ownedQuantity",
                COALESCE(r.reserved_qty, 0) AS "reservedQuantity",
                (COALESCE(o.owned_qty, 0) - COALESCE(r.reserved_qty, 0)) AS "availableQuantity"
         FROM product p
         LEFT JOIN owned o ON o.fk_id = p.id
         LEFT JOIN reserved r ON r.fk_id = p.id
         WHERE p.status = 'ACTIVE' AND p.deleted_at IS NULL
           AND (
             COALESCE(o.owned_qty, 0) < 0
             OR (COALESCE(o.owned_qty, 0) - COALESCE(r.reserved_qty, 0)) < 0
             OR COALESCE(r.reserved_qty, 0) < 0
           )
         ORDER BY p.sku ASC, p.variant_no ASC, p.id ASC`,
        { type: sequelize.QueryTypes.SELECT },
      ),
      sequelize.query(
        `WITH owned AS (
           SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned_qty
           FROM stock_records
           WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND "deletedAt" IS NULL
           GROUP BY fk_id
         )
         SELECT m.id AS "fkId", m.sku, m.variant_no AS "variantNo", m.variant_id AS "variantId", m.name, m.memo_unit AS "memoUnit", m.unit,
                COALESCE(o.owned_qty, 0) AS "ownedQuantity",
                0 AS "reservedQuantity",
                COALESCE(o.owned_qty, 0) AS "availableQuantity"
         FROM material m
         LEFT JOIN owned o ON o.fk_id = m.id
         WHERE m.status = 'ACTIVE' AND m.deleted_at IS NULL
           AND COALESCE(o.owned_qty, 0) < 0
         ORDER BY m.sku ASC, m.variant_no ASC, m.id ASC`,
        { type: sequelize.QueryTypes.SELECT },
      ),
    ]);

    const negativeStockItems = [];
    const integrityIssues = [];

    for (const r of prodNegRows) {
      const owned = roundQty(r.ownedQuantity);
      const reserved = roundQty(r.reservedQuantity);
      const available = roundQty(r.availableQuantity);
      const item = {
        key: `neg:PRODUCT:${r.fkId}`,
        itemType: 'PRODUCT',
        fkId: Number(r.fkId),
        sku: r.sku,
        variantNo: Number(r.variantNo || 0),
        variantId: r.variantId,
        name: r.name,
        memoUnit: r.memoUnit ?? null,
        unit: r.unit,
        ownedQuantity: owned,
        reservedQuantity: reserved,
        availableQuantity: available,
      };
      if (reserved < 0) integrityIssues.push(item);
      else negativeStockItems.push(item);
    }

    for (const r of matNegRows) {
      negativeStockItems.push({
        key: `neg:MATERIAL:${r.fkId}`,
        itemType: 'MATERIAL',
        fkId: Number(r.fkId),
        sku: r.sku,
        variantNo: Number(r.variantNo || 0),
        variantId: r.variantId,
        name: r.name,
        memoUnit: r.memoUnit ?? null,
        unit: r.unit,
        ownedQuantity: roundQty(r.ownedQuantity),
        reservedQuantity: 0,
        availableQuantity: roundQty(r.availableQuantity),
      });
    }

    const pendingNotices = [];
    if (isAdminOrAbove) {
      const [[counts]] = await sequelize.query(
        `SELECT
          (SELECT COUNT(*)::int FROM inventory_transaction_history WHERE status = 'DRAFT' AND deleted_at IS NULL) AS pending_tx,
          (SELECT COUNT(*)::int FROM bills WHERE status = 'PENDING' AND deleted_at IS NULL) AS pending_bills,
          (SELECT COUNT(*)::int FROM conversion_records WHERE status = 'PENDING' AND "deletedAt" IS NULL) AS pending_conversions,
          (SELECT COUNT(*)::int FROM sales_refunds WHERE status IN ('PENDING', 'APPROVED')) AS active_refunds`,
      );
      if (counts?.pending_tx > 0) pendingNotices.push({ key: 'pending:tx', label: `${counts.pending_tx} inventory transaction(s) awaiting approval`, path: '/approval/center' });
      if (counts?.pending_bills > 0) pendingNotices.push({ key: 'pending:bills', label: `${counts.pending_bills} pending bill(s) awaiting approval`, path: '/bills' });
      if (counts?.pending_conversions > 0) pendingNotices.push({ key: 'pending:conversions', label: `${counts.pending_conversions} conversion(s) awaiting approval`, path: '/conversion/approvals' });
      if (counts?.active_refunds > 0) pendingNotices.push({ key: 'pending:refunds', label: `${counts.active_refunds} sales refund(s) in progress`, path: '/sales/refund-history' });
    }

    return {
      negativeStockItems,
      integrityIssues,
      pendingNotices,
      generatedAt: new Date().toISOString(),
    };
  },
};

export default CurrentInventoryService;
