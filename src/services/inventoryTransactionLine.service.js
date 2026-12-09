import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';
import { parseUserQty3 } from '../core/precision.js';

export class InventoryTransactionLineError extends Error {
  constructor(message, status = 400, code = 'INVALID_TRANSACTION_LINE') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// A draft must retain the exact sellable identity selected by the user. SKU is
// a display/search grouping and can point to several price variants, so it is
// only a fallback for old clients that did not send an ID or variant_id.
export async function normalizeInventoryTransactionLines(
  lines,
  transaction,
  { defaultItemType = 'PRODUCT', enforceItemType = null } = {},
) {
  const normalized = [];

  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index] || {};
    const itemType = String(source.type || source.item_type || defaultItemType).toUpperCase();
    if (!['PRODUCT', 'MATERIAL'].includes(itemType)) {
      throw new InventoryTransactionLineError(`Invalid item type at line ${index + 1}`);
    }
    if (enforceItemType && itemType !== String(enforceItemType).toUpperCase()) {
      throw new InventoryTransactionLineError(
        `GRN transactions are strictly for ${enforceItemType} items (line ${index + 1} received ${itemType})`,
        400,
        'GRN_MATERIAL_ONLY',
      );
    }

    const Model = itemType === 'PRODUCT' ? Product : Material;
    const submittedId =
      itemType === 'MATERIAL'
        ? Number(source.fk_id || source.material_id || source.product_id)
        : Number(source.fk_id || source.product_id || source.material_id);
    const variantId = String(source.variant_id || '').trim();
    const sku = String(
      source.material_sku ||
        source.material_code ||
        source.product_sku ||
        source.product_code ||
        source.sku ||
        '',
    ).trim();
    let item = null;

    if (variantId) {
      item = await Model.findOne({ where: { variant_id: variantId }, transaction });
      if (item && Number.isInteger(submittedId) && submittedId > 0 && item.id !== submittedId) {
        throw new InventoryTransactionLineError(`Product/material ID and price variant do not match at line ${index + 1}`, 400, 'VARIANT_IDENTITY_MISMATCH');
      }
    } else if (Number.isInteger(submittedId) && submittedId > 0) {
      item = await Model.findByPk(submittedId, { transaction });
    } else if (sku) {
      // Legacy compatibility only. A multi-variant SKU is ambiguous and must
      // be selected again rather than silently choosing the first variant.
      const matches = await Model.findAll({ where: { sku }, limit: 2, transaction });
      if (matches.length > 1) {
        throw new InventoryTransactionLineError(`Line ${index + 1} needs an exact price variant, not only SKU ${sku}`);
      }
      item = matches[0] || null;
    }

    if (!item || item.status !== 'ACTIVE') {
      throw new InventoryTransactionLineError(`The selected ${itemType.toLowerCase()} is unavailable at line ${index + 1}`, 409, 'ITEM_UNAVAILABLE');
    }

    const isAdjustment = Object.prototype.hasOwnProperty.call(source, 'adjusted_qty');
    let quantity = null;
    if (isAdjustment) {
      try {
        source.adjusted_qty = parseUserQty3(source.adjusted_qty, `Line ${index + 1} adjusted_qty`, {
          allowZero: true,
          allowNegative: true,
        });
      } catch (err) {
        throw new InventoryTransactionLineError(err.message, err.status || 400, err.code || 'INVALID_TRANSACTION_LINE');
      }
    } else {
      try {
        quantity = parseUserQty3(source.qty, `Line ${index + 1} quantity`, { allowZero: false });
        source.qty = quantity;
      } catch (err) {
        throw new InventoryTransactionLineError(err.message, err.status || 400, err.code || 'INVALID_TRANSACTION_LINE');
      }
    }

    const canonical = {
      ...source,
      fk_id: item.id,
      product_id: item.id,
      type: itemType,
      item_type: itemType,
      sku: item.sku,
      variant_no: item.variant_no ?? 0,
      product_code: item.sku,
      product_sku: item.sku,
      variant_id: item.variant_id,
      item_name: item.name,
      product_name: item.name,
      memo_unit: item.memo_unit ?? null,
      ...(itemType === 'MATERIAL'
        ? {
            material_id: item.id,
            material_code: item.sku,
            material_sku: item.sku,
            material_name: item.name,
          }
        : {}),
      unit: source.unit || item.unit || null,
      ...(source.purchase_cost == null && source.cost == null && item.cost != null
        ? { purchase_cost: Number(item.cost), cost: Number(item.cost) }
        : {}),
    };
    normalized.push({
      source: canonical,
      record: {
        line_number: index + 1,
        item_type: itemType,
        fk_id: item.id,
        sku: item.sku,
        variant_id: item.variant_id,
        item_name: item.name,
        quantity: Number.isFinite(quantity) ? quantity : null,
        unit: canonical.unit,
        reason: source.reason || null,
        line_data: canonical,
      },
    });
  }
  return normalized;
}
