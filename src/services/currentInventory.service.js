import sequelize from '../config/db.js';

const INVENTORY_STATUSES = new Set(['IN_STOCK', 'FULLY_ALLOCATED', 'OUT_OF_STOCK', 'INTEGRITY_ERROR']);

const number = (value) => Number(value || 0);

const normalizeRow = (row) => ({
  productId: number(row.productId),
  inventoryKey: `PRODUCT:${row.productId}`,
  variantId: row.variantId,
  sku: row.sku,
  productName: row.productName,
  unit: row.unit,
  currentPrice: number(row.currentPrice),
  ownedQuantity: number(row.ownedQuantity),
  reservedQuantity: number(row.reservedQuantity),
  availableQuantity: number(row.availableQuantity),
  inventoryStatus: row.inventoryStatus,
});

// This is a read-only snapshot of the two authoritative sources.  It does
// not use stock_current_values: that table remains a rebuildable display cache.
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
      p.variant_id AS "variantId",
      p.sku AS "sku",
      p.name AS "productName",
      p.unit AS "unit",
      p.mrp AS "currentPrice",
      COALESCE(owned.owned_quantity, 0) AS "ownedQuantity",
      COALESCE(reserved.reserved_quantity, 0) AS "reservedQuantity",
      COALESCE(owned.owned_quantity, 0) - COALESCE(reserved.reserved_quantity, 0) AS "availableQuantity",
      CASE
        WHEN COALESCE(owned.owned_quantity, 0) < 0
          OR COALESCE(reserved.reserved_quantity, 0) < 0
          OR COALESCE(reserved.reserved_quantity, 0) > COALESCE(owned.owned_quantity, 0)
          THEN 'INTEGRITY_ERROR'
        WHEN COALESCE(owned.owned_quantity, 0) > 0
          AND COALESCE(owned.owned_quantity, 0) - COALESCE(reserved.reserved_quantity, 0) > 0
          THEN 'IN_STOCK'
        WHEN COALESCE(owned.owned_quantity, 0) > 0
          AND COALESCE(reserved.reserved_quantity, 0) = COALESCE(owned.owned_quantity, 0)
          THEN 'FULLY_ALLOCATED'
        WHEN COALESCE(owned.owned_quantity, 0) = 0
          AND COALESCE(reserved.reserved_quantity, 0) = 0
          THEN 'OUT_OF_STOCK'
        ELSE 'INTEGRITY_ERROR'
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
  ORDER BY "productName" ASC, "productId" ASC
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

  async getSkuAvailabilityGroups({ search } = {}) {
    // SKU search is intentionally a group: several current Product rows can
    // share it (for example separate price variants).  Aggregate only for the
    // parent display; the next modal always returns exact Product identities.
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
      group.availableQuantity += item.availableQuantity;
      if (item.inventoryStatus === 'INTEGRITY_ERROR') group.inventoryStatus = 'INTEGRITY_ERROR';
      groups.set(key, group);
    });
    for (const group of groups.values()) {
      if (group.inventoryStatus !== 'INTEGRITY_ERROR') {
        group.inventoryStatus = group.availableQuantity > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
      }
    }
    return [...groups.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  },
};

export default CurrentInventoryService;
