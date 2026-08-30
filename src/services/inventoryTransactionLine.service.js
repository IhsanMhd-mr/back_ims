import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';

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
export async function normalizeInventoryTransactionLines(lines, transaction) {
  const normalized = [];

  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index] || {};
    const itemType = String(source.type || source.item_type || 'PRODUCT').toUpperCase();
    if (!['PRODUCT', 'MATERIAL'].includes(itemType)) {
      throw new InventoryTransactionLineError(`Invalid item type at line ${index + 1}`);
    }

    const Model = itemType === 'PRODUCT' ? Product : Material;
    const submittedId = Number(source.fk_id || source.product_id || source.material_id);
    const variantId = String(source.variant_id || '').trim();
    const sku = String(source.product_sku || source.product_code || source.sku || '').trim();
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

    const quantity = Number(source.qty);
    const isAdjustment = Object.prototype.hasOwnProperty.call(source, 'adjusted_qty');
    if (!isAdjustment && (!Number.isFinite(quantity) || quantity <= 0)) {
      throw new InventoryTransactionLineError(`Quantity must be greater than zero at line ${index + 1}`);
    }

    const canonical = {
      ...source,
      product_id: item.id,
      fk_id: item.id,
      type: itemType,
      product_code: item.sku,
      product_sku: item.sku,
      variant_id: item.variant_id,
      product_name: item.name,
      unit: source.unit || item.unit || null,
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
