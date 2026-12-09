import { ConversionTemplate } from '../models/conversion-template.model.js';
import { ConversionRecord } from '../models/conversion-record.model.js';
import { Stock } from '../models/stock.model.js';
import { Op } from 'sequelize';

/**
 * Conversion Repository
 * Handles all operations related to conversion templates and records
 */
const ConversionRepo = {
  /**
   * Create a new conversion template
   */
  createTemplate: async (templateData) => {
    try {
      const {
        template_name,
        description,
        inputs,
        outputs,
        created_by,
      } = templateData;

      if (!template_name || !inputs?.length || !outputs?.length) {
        return {
          success: false,
          message: 'template_name, inputs, and outputs are required',
        };
      }

      const newTemplate = await ConversionTemplate.create({
        template_name,
        description,
        template_data: { inputs, outputs },
        created_by,
        status: 'ACTIVE',
      });

      return {
        success: true,
        data: newTemplate,
        message: 'Template created successfully',
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get all templates (paginated)
   */
  getTemplates: async ({ page = 1, limit = 20, status = 'ACTIVE' } = {}) => {
    try {
      const offset = (page - 1) * limit;
      const where = status ? { status } : {};

      const { rows, count } = await ConversionTemplate.findAndCountAll({
        where,
        limit,
        offset,
        order: [['createdAt', 'DESC']],
      });

      return {
        success: true,
        data: rows,
        total: count,
        page,
        limit,
        pages: Math.ceil(count / limit),
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get template by ID
   */
  getTemplateById: async (templateId) => {
    try {
      const template = await ConversionTemplate.findByPk(templateId);

      if (!template) {
        return { success: false, message: 'Template not found' };
      }

      return { success: true, data: template };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get template by name
   */
  getTemplateByName: async (templateName) => {
    try {
      const template = await ConversionTemplate.findOne({
        where: { template_name: templateName },
      });

      if (!template) {
        return { success: false, message: 'Template not found' };
      }

      return { success: true, data: template };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Update template
   */
  updateTemplate: async (templateId, updates) => {
    try {
      const template = await ConversionTemplate.findByPk(templateId);

      if (!template) {
        return { success: false, message: 'Template not found' };
      }

      // If template_data is being updated, ensure it has valid structure
      if (updates.inputs || updates.outputs) {
        updates.template_data = {
          inputs: updates.inputs || template.template_data.inputs,
          outputs: updates.outputs || template.template_data.outputs,
        };
        delete updates.inputs;
        delete updates.outputs;
      }

      await template.update(updates);

      return {
        success: true,
        data: template,
        message: 'Template updated successfully',
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Delete/archive template
   */
  deleteTemplate: async (templateId, deletedBy) => {
    try {
      const template = await ConversionTemplate.findByPk(templateId);

      if (!template) {
        return { success: false, message: 'Template not found' };
      }

      await template.update({ status: 'ARCHIVED', deleted_by: deletedBy });
      await template.destroy(); // soft-delete via paranoid

      return { success: true, message: 'Template archived successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get available stock for a SKU (net IN - OUT, minus active bill allocations for PRODUCT)
   */
  getStockBySku: async (sku, itemType = null, options = {}) => {
    try {
      const normalizedType = itemType ? String(itemType).toUpperCase() : null;
      const fkId = Number(options.fk_id) > 0 ? Number(options.fk_id) : null;
      const variantId = options.variant_id ? String(options.variant_id).trim() : null;
      const transaction = options.transaction || undefined;

      const summaryRows = await Stock.sequelize.query(
        `
        SELECT
          s.item_type,
          s.fk_id,
          MAX(s.unit) AS unit,
          COALESCE(SUM(CASE WHEN s.movement_type = 'IN' THEN s.qty ELSE -s.qty END), 0) AS owned_qty
        FROM stock_records s
        WHERE s.sku = :sku
          AND s.status = 'ACTIVE' AND s."deletedAt" IS NULL
          AND (:itemType IS NULL OR s.item_type = :itemType)
          AND (:fkId IS NULL OR s.fk_id = :fkId)
          AND (:variantId IS NULL OR s.variant_id = :variantId)
        GROUP BY s.item_type, s.fk_id
        `,
        {
          replacements: { sku, itemType: normalizedType, fkId, variantId },
          type: Stock.sequelize.QueryTypes.SELECT,
          transaction,
        },
      );

      if (!summaryRows || summaryRows.length === 0) {
        return {
          success: false,
          available_qty: 0,
          message: 'No stock found for this SKU',
        };
      }

      const ownedQty = summaryRows.reduce((sum, r) => sum + Number(r.owned_qty || 0), 0);
      const productFkIds = summaryRows
        .filter((r) => r.item_type === 'PRODUCT' && Number.isInteger(Number(r.fk_id)))
        .map((r) => Number(r.fk_id));

      let reservedQty = 0;
      if (productFkIds.length > 0) {
        const [allocRow] = await Stock.sequelize.query(
          `
          SELECT COALESCE(SUM(quantity), 0) AS reserved_qty
          FROM bill_allocations
          WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND fk_id IN (:productFkIds)
          `,
          {
            replacements: { productFkIds },
            type: Stock.sequelize.QueryTypes.SELECT,
            transaction,
          },
        );
        reservedQty = Number(allocRow?.reserved_qty || 0);
      }

      const availableQty = Math.max(0, ownedQty - reservedQty);

      const batchRows = await Stock.sequelize.query(
        `
        SELECT s.id, s.batch_number, s.cost, s.date,
               s.qty - COALESCE(consumed.total_out, 0) AS remaining_qty
        FROM stock_records s
        LEFT JOIN (
          SELECT source_batch_id, SUM(qty) AS total_out
          FROM stock_records
          WHERE movement_type = 'OUT' AND status = 'ACTIVE' AND "deletedAt" IS NULL
            AND source_batch_id IS NOT NULL
          GROUP BY source_batch_id
        ) consumed ON consumed.source_batch_id = s.id
        WHERE s.sku = :sku
          AND s.status = 'ACTIVE' AND s."deletedAt" IS NULL
          AND s.movement_type = 'IN'
          AND (:itemType IS NULL OR s.item_type = :itemType)
          AND (:fkId IS NULL OR s.fk_id = :fkId)
          AND (:variantId IS NULL OR s.variant_id = :variantId)
          AND (s.qty - COALESCE(consumed.total_out, 0)) > 0
        ORDER BY s.date ASC, s.id ASC
        `,
        {
          replacements: { sku, itemType: normalizedType, fkId, variantId },
          type: Stock.sequelize.QueryTypes.SELECT,
          transaction,
        },
      );

      return {
        success: true,
        sku,
        owned_qty: ownedQty,
        reserved_qty: reservedQty,
        available_qty: availableQty,
        unit: summaryRows[0].unit,
        item_type: summaryRows[0].item_type,
        batches: batchRows.map((b) => ({
          id: b.id,
          batch_number: b.batch_number,
          qty: Number(b.remaining_qty),
          cost: b.cost,
          date: b.date,
        })),
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Create conversion record (after successful stock movements).
   * Accepts an optional { transaction } so this write can participate in the
   * caller's stock-movement transaction instead of being a separate,
   * non-atomic commit — see stockMovement.service.js's header comment.
   */
  createConversionRecord: async (conversionData, options = {}) => {
    try {
      const {
        conversion_ref,
        template_id,
        template_name,
        inputs,
        outputs,
        total_input_cost,
        created_by,
        notes,
      } = conversionData;

      if (!conversion_ref || !inputs || !outputs) {
        return {
          success: false,
          message: 'conversion_ref, inputs, and outputs are required',
        };
      }

      const newRecord = await ConversionRecord.create({
        conversion_ref,
        template_id,
        template_name,
        inputs,
        outputs,
        total_input_cost: total_input_cost || 0,
        notes,
        created_by,
        status: 'COMPLETED',
      }, { transaction: options.transaction });

      return {
        success: true,
        data: newRecord,
        message: 'Conversion record created successfully',
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get conversion records (paginated)
   */
  getConversionRecords: async ({
    page = 1,
    limit = 20,
    status = 'COMPLETED',
  } = {}) => {
    try {
      const offset = (page - 1) * limit;
      const where = status ? { status } : {};

      const { rows, count } = await ConversionRecord.findAndCountAll({
        where,
        include: [
          {
            model: ConversionTemplate,
            as: 'template',
            attributes: ['id', 'template_name'],
          },
        ],
        limit,
        offset,
        order: [['createdAt', 'DESC']],
      });

      return {
        success: true,
        data: rows,
        total: count,
        page,
        limit,
        pages: Math.ceil(count / limit),
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get conversion record by ID
   */
  getConversionRecordById: async (recordId) => {
    try {
      const record = await ConversionRecord.findByPk(recordId, {
        include: [
          {
            model: ConversionTemplate,
            as: 'template',
          },
        ],
      });

      if (!record) {
        return { success: false, message: 'Conversion record not found' };
      }

      return { success: true, data: record };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  /**
   * Get conversion record by reference
   */
  getConversionRecordByRef: async (conversionRef) => {
    try {
      const record = await ConversionRecord.findOne({
        where: { conversion_ref: conversionRef },
        include: [
          {
            model: ConversionTemplate,
            as: 'template',
          },
        ],
      });

      if (!record) {
        return { success: false, message: 'Conversion record not found' };
      }

      return { success: true, data: record };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
};

export default ConversionRepo;
