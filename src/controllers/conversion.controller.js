import ConversionRepo from '../repositories/conversion.repository.js';
import StockRepo from '../repositories/stock.repository.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';
import { Op } from 'sequelize';
import { consumeFIFO, produceStock } from '../services/stockMovement.service.js';
import { lockAndValidateInventoryMovements, resolveProductMovementReferences } from '../services/productInventory.service.js';

/**
 * Conversion Controller
 * Handles all conversion-related endpoints
 */
const ConversionController = {
  /**
   * GET /conversion/templates
   * Get all conversion templates (paginated, filtered by status)
   */
  getTemplates: async (req, res) => {
    try {
      const { page = 1, limit = 20, status = 'ACTIVE' } = req.query;

      const result = await ConversionRepo.getTemplates({
        page: parseInt(page),
        limit: parseInt(limit),
        status,
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * GET /conversion/templates/:id
   * Get a specific template by ID
   */
  getTemplateById: async (req, res) => {
    try {
      const { id } = req.params;

      const result = await ConversionRepo.getTemplateById(id);

      if (!result.success) {
        return res.status(404).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * POST /conversion/templates
   * Create a new conversion template
   */
  createTemplate: async (req, res) => {
    try {
      const { template_name, description, inputs, outputs } = req.body;
      const userId = req.user?.id || null;

      if (!template_name || !inputs?.length || !outputs?.length) {
        return res.status(400).json({
          success: false,
          message: 'template_name, inputs array, and outputs array are required',
        });
      }

      const result = await ConversionRepo.createTemplate({
        template_name,
        description,
        inputs,
        outputs,
        created_by: userId,
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      return res.status(201).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * PUT /conversion/templates/:id
   * Update a conversion template
   */
  updateTemplate: async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      const result = await ConversionRepo.updateTemplate(id, updates);

      if (!result.success) {
        return res.status(404).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * DELETE /conversion/templates/:id
   * Archive/delete a template
   */
  deleteTemplate: async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user?.id || null;

      const result = await ConversionRepo.deleteTemplate(id, userId);

      if (!result.success) {
        return res.status(404).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * GET /conversion/stock-check?sku=SAND-100
   * Check available stock for a SKU
   */
  checkStock: async (req, res) => {
    try {
      const { sku, item_type } = req.query;

      if (!sku) {
        return res.status(400).json({
          success: false,
          message: 'sku query parameter is required',
        });
      }

      const result = await ConversionRepo.getStockBySku(sku, item_type, { fk_id: req.query.fk_id, variant_id: req.query.variant_id });

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * POST /conversion/execute
   * Execute a conversion transaction
   * 1. Validate stock availability
   * 2. Create OUT movements for inputs
   * 3. Create IN movements for outputs
   * 4. Create conversion record
   */
  executeConversion: async (req, res) => {
    const t = await Stock.sequelize.transaction();

    try {
      const {
        template_id,
        template_name,
        inputs, // [{ sku, qty, unit, item_type, fk_id }]
        outputs, // [{ sku, qty, unit, item_type, fk_id }]
        notes,
      } = req.body;
      const userId = req.user?.id || null;

      if (!inputs?.length || !outputs?.length) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: 'inputs and outputs are required',
        });
      }

      // Product inputs compete with pending bill allocations; product outputs
      // coordinate on the same mutex even though they increase owned stock.
      const inventoryMovements = await resolveProductMovementReferences([
        ...inputs.map((line, index) => ({ ...line, movement_type: 'OUT', __role: 'input', __index: index })),
        ...outputs.map((line, index) => ({ ...line, movement_type: 'IN', __role: 'output', __index: index })),
      ], t);
      await lockAndValidateInventoryMovements(inventoryMovements, t);
      const resolvedInputs = [...inputs];
      const resolvedOutputs = [...outputs];
      inventoryMovements.forEach((movement) => {
        if (movement.__role === 'input') resolvedInputs[movement.__index] = { ...resolvedInputs[movement.__index], fk_id: movement.fk_id, variant_id: movement.variant_id, sku: movement.sku, item_name: movement.item_name, unit: resolvedInputs[movement.__index].unit || movement.unit };
        if (movement.__role === 'output') resolvedOutputs[movement.__index] = { ...resolvedOutputs[movement.__index], fk_id: movement.fk_id, variant_id: movement.variant_id, sku: movement.sku, item_name: movement.item_name, unit: resolvedOutputs[movement.__index].unit || movement.unit };
      });

      // Generate a matching batch number for the entire conversion
      const today = new Date();
      const year = today.getFullYear();
      const month = String(today.getMonth() + 1).padStart(2, '0');
      const day = String(today.getDate()).padStart(2, '0');
      // const batchNumber = `PROD-${year}${month}${day}-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;

      // Generate conversion reference early (needed for stock descriptions)
      const conversionRef = `CONV-${year}${month}-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;
      const batchNumber = conversionRef; // Use conversion reference as batch number
      // Step 1: Validate stock availability for all inputs
      const stockValidation = [];
      for (const input of resolvedInputs) {
        const stock = await ConversionRepo.getStockBySku(input.sku, input.item_type, { fk_id: input.fk_id, variant_id: input.variant_id, transaction: t });
        if (!stock.success || stock.available_qty < input.qty) {
          await t.rollback();
          return res.status(400).json({
            success: false,
            message: `Insufficient stock for ${input.sku}. Required: ${input.qty}, Available: ${stock.available_qty}`,
          });
        }
        stockValidation.push(stock);
      }

      // Step 2: Create OUT movements for inputs (FIFO consume — shared with
      // Production's execute path, see stockMovement.service.js)
      const { outMovements, totalCost: totalInputCost } = await consumeFIFO(resolvedInputs, {
        transaction: t,
        batchNumber,
        source: 'PRODUCTION',
        buildDescription: () => `Spent in conversion: ${conversionRef}`,
        createdBy: userId,
      });

      // Step 3: Create IN movements for outputs
      const { inMovements } = await produceStock(resolvedOutputs, {
        transaction: t,
        batchNumber,
        source: 'PRODUCTION',
        buildDescription: () => `Produced in conversion: ${conversionRef}`,
        createdBy: userId,
      });

      // Step 4: Create conversion record — inside the same transaction as
      // the stock movements above (previously a separate, non-atomic write).
      const recordResult = await ConversionRepo.createConversionRecord({
        conversion_ref: conversionRef,
        template_id,
        template_name,
        inputs: resolvedInputs.map((i) => ({
          sku: i.sku,
          qty: i.qty,
          unit: i.unit,
          item_type: i.item_type,
          fk_id: i.fk_id,
        })),
        outputs: resolvedOutputs.map((o) => ({
          sku: o.sku,
          qty: o.qty,
          unit: o.unit,
          item_type: o.item_type,
          fk_id: o.fk_id,
        })),
        total_input_cost: totalInputCost,
        notes,
        created_by: userId,
      }, { transaction: t });

      if (!recordResult.success) {
        await t.rollback();
        return res.status(400).json(recordResult);
      }

      // Commit transaction
      await t.commit();

      // Refresh current values for all affected items (inputs and outputs)
      const allMovements = [...outMovements, ...inMovements];
      await refreshCurrentValueBulk(allMovements).catch(err => console.error('Refresh error:', err));

      return res.status(201).json({
        success: true,
        data: {
          conversion_record: recordResult.data,
          conversion_ref: conversionRef,
          movements_created: outMovements.length + inMovements.length,
        },
        message: 'Conversion executed successfully',
      });
    } catch (err) {
      await t.rollback();
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * GET /conversion/records
   * Get all conversion records (paginated)
   */
  getRecords: async (req, res) => {
    try {
      const { page = 1, limit = 20, status = 'COMPLETED' } = req.query;

      const result = await ConversionRepo.getConversionRecords({
        page: parseInt(page),
        limit: parseInt(limit),
        status,
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },

  /**
   * GET /conversion/records/:id
   * Get a specific conversion record
   */
  getRecordById: async (req, res) => {
    try {
      const { id } = req.params;

      const result = await ConversionRepo.getConversionRecordById(id);

      if (!result.success) {
        return res.status(404).json(result);
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ success: false, ...(err.code && { code: err.code }), message: err.message, ...(err.details && { details: err.details }) });
    }
  },
};

export default ConversionController;
