import { Op } from 'sequelize';
import { ConversionTemplate } from '../../models/conversion-template.model.js';
import { ConversionRecord } from '../../models/conversion-record.model.js';
import IdempotencyService from '../../core/idempotency.service.js';
import { roundQty, roundMoney, addQty, subQty, mulQty } from '../../core/precision.js';

export class ConversionDomainError extends Error {
  constructor(message, status = 400, code = 'CONVERSION_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function createConversionService({ sequelize, catalogApi, inventoryCoreApi }) {
  if (!catalogApi || !inventoryCoreApi) {
    throw new Error('[StockConversion] catalogApi and inventoryCoreApi are required');
  }

  async function normalizeAndValidateLines(rawLines, defaultType, { rejectDuplicates = false, transaction } = {}) {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw new ConversionDomainError('At least one line item is required', 400, 'EMPTY_LINES');
    }

    const prepared = rawLines.map((line, idx) => {
      const qty = roundQty(line?.qty ?? line?.quantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new ConversionDomainError(
          `Line ${idx + 1} (${line?.sku || 'item'}) quantity must be greater than zero`,
          400,
          'INVALID_QUANTITY',
        );
      }
      const wastagePercent = line?.wastage_percent != null ? Number(line.wastage_percent) : 0;
      if (!Number.isFinite(wastagePercent) || wastagePercent < 0 || wastagePercent >= 100) {
        throw new ConversionDomainError(
          `Line ${idx + 1} wastage_percent must be between 0 and 99.99`,
          400,
          'INVALID_WASTAGE_PERCENT',
        );
      }
      return {
        sku: String(line?.sku || '').trim(),
        variant_id: line?.variant_id ? String(line.variant_id).trim() : null,
        fk_id: Number(line?.fk_id) > 0 ? Number(line.fk_id) : null,
        item_type: String(line?.item_type || defaultType).toUpperCase(),
        item_name: line?.item_name ? String(line.item_name).trim() : '',
        qty,
        unit: line?.unit ? String(line.unit).trim() : '',
        ...(wastagePercent > 0 ? { wastage_percent: roundQty(wastagePercent) } : {}),
        ...(line?.cost != null ? { cost: roundMoney(line.cost) } : {}),
      };
    });

    const resolved = await catalogApi.resolveMovementReferences(prepared, transaction).catch((err) => {
      throw new ConversionDomainError(err.message, err.status || 400, err.code || 'ITEM_REFERENCE_INVALID');
    });

    // Verify every referenced catalog item exists and is ACTIVE
    const seenIdentities = new Set();
    const finalLines = [];

    for (let idx = 0; idx < resolved.length; idx += 1) {
      const line = resolved[idx];
      const fkId = Number(line.fk_id);
      if (!Number.isInteger(fkId) || fkId <= 0) {
        throw new ConversionDomainError(
          `Line ${idx + 1} (${line.sku || 'unknown'}) requires a valid product/material reference`,
          400,
          'MISSING_ITEM_IDENTITY',
        );
      }

      const itemRecord =
        line.item_type === 'MATERIAL'
          ? await catalogApi.getMaterialById(fkId, { transaction })
          : await catalogApi.getProductById(fkId, { transaction });

      if (!itemRecord || itemRecord.status !== 'ACTIVE') {
        throw new ConversionDomainError(
          `${line.item_type} #${fkId} (${line.sku || 'unknown'}) does not exist or is inactive`,
          409,
          'ITEM_INACTIVE_OR_MISSING',
        );
      }

      const identityKey = `${line.item_type}:${itemRecord.id}`;
      if (rejectDuplicates && seenIdentities.has(identityKey)) {
        throw new ConversionDomainError(
          `Duplicate ${line.item_type.toLowerCase()} entry for ${itemRecord.variant_id || itemRecord.sku} — combine quantities into one row`,
          400,
          'DUPLICATE_TEMPLATE_LINE',
        );
      }
      seenIdentities.add(identityKey);

      finalLines.push({
        sku: itemRecord.sku,
        variant_id: itemRecord.variant_id || line.variant_id || null,
        fk_id: itemRecord.id,
        item_type: line.item_type,
        item_name: line.item_name || itemRecord.name,
        qty: line.qty,
        unit: line.unit || itemRecord.unit || 'pcs',
        ...(line.wastage_percent ? { wastage_percent: line.wastage_percent } : {}),
        cost: line.cost != null ? roundMoney(line.cost) : roundMoney(itemRecord.cost || 0),
      });
    }

    return finalLines;
  }

  function computeBaseOutputQty(templateData) {
    const outputs = templateData?.outputs || [];
    return roundQty(outputs.reduce((sum, o) => sum + Number(o.qty || 0), 0)) || 1;
  }

  return {
    // =========================================================================
    // SIDE A — CONVERSION TEMPLATES
    // =========================================================================
    async listTemplates({ page = 1, limit = 50, status = 'ACTIVE', search = '' } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
      const offset = (safePage - 1) * safeLimit;
      const where = {};

      const normalizedStatus = String(status || '').trim().toUpperCase();
      if (normalizedStatus && normalizedStatus !== 'ALL') {
        where.status = normalizedStatus;
      } else {
        where.status = { [Op.in]: ['ACTIVE', 'INACTIVE'] };
      }

      const cleanSearch = String(search || '').trim();
      if (cleanSearch) {
        where[Op.or] = [
          { template_name: { [Op.iLike]: `%${cleanSearch}%` } },
          { description: { [Op.iLike]: `%${cleanSearch}%` } },
        ];
      }

      const { rows, count } = await ConversionTemplate.findAndCountAll({
        where,
        limit: safeLimit,
        offset,
        order: [['createdAt', 'DESC']],
      });

      return {
        success: true,
        data: rows,
        total: count,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(count / safeLimit) || 1,
      };
    },

    async getTemplateById(id) {
      const template = await ConversionTemplate.findByPk(id);
      if (!template) {
        throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
      }
      return { success: true, data: template };
    },

    async createTemplate({ template_name, description, inputs, outputs, expected_wastage_percent = 0, created_by = null }) {
      const cleanName = String(template_name || '').trim();
      if (!cleanName) {
        throw new ConversionDomainError('template_name is required', 400, 'TEMPLATE_NAME_REQUIRED');
      }

      return sequelize.transaction(async (transaction) => {
        const existingName = await ConversionTemplate.findOne({
          where: { template_name: cleanName },
          paranoid: false,
          transaction,
        });
        if (existingName) {
          throw new ConversionDomainError(
            `A template named "${cleanName}" already exists`,
            409,
            'TEMPLATE_NAME_EXISTS',
          );
        }

        const normalizedInputs = await normalizeAndValidateLines(inputs, 'MATERIAL', {
          rejectDuplicates: true,
          transaction,
        });
        const normalizedOutputs = await normalizeAndValidateLines(outputs, 'PRODUCT', {
          rejectDuplicates: true,
          transaction,
        });

        const template = await ConversionTemplate.create(
          {
            template_name: cleanName,
            description: description ? String(description).trim() : null,
            template_data: {
              inputs: normalizedInputs,
              outputs: normalizedOutputs,
              ...(Number(expected_wastage_percent) > 0
                ? { expected_wastage_percent: roundQty(expected_wastage_percent) }
                : {}),
            },
            status: 'ACTIVE',
            created_by,
          },
          { transaction },
        );

        return {
          success: true,
          data: template,
          message: 'Template created successfully',
        };
      });
    },

    async updateTemplate(id, updates = {}, userId = null) {
      return sequelize.transaction(async (transaction) => {
        const template = await ConversionTemplate.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!template) {
          throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
        }

        const patch = { updated_by: userId };

        if (updates.template_name !== undefined) {
          const cleanName = String(updates.template_name || '').trim();
          if (!cleanName) {
            throw new ConversionDomainError('template_name cannot be empty', 400, 'TEMPLATE_NAME_REQUIRED');
          }
          if (cleanName !== template.template_name) {
            const dup = await ConversionTemplate.findOne({
              where: { template_name: cleanName, id: { [Op.ne]: template.id } },
              paranoid: false,
              transaction,
            });
            if (dup) {
              throw new ConversionDomainError(`Template name "${cleanName}" already exists`, 409, 'TEMPLATE_NAME_EXISTS');
            }
          }
          patch.template_name = cleanName;
        }

        if (updates.description !== undefined) {
          patch.description = updates.description ? String(updates.description).trim() : null;
        }

        if (updates.status !== undefined) {
          const nextStatus = String(updates.status).toUpperCase();
          if (!['ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(nextStatus)) {
            throw new ConversionDomainError('Invalid template status', 400, 'INVALID_TEMPLATE_STATUS');
          }
          patch.status = nextStatus;
        }

        if (updates.inputs !== undefined || updates.outputs !== undefined || updates.expected_wastage_percent !== undefined) {
          const nextInputs = updates.inputs !== undefined
            ? await normalizeAndValidateLines(updates.inputs, 'MATERIAL', { rejectDuplicates: true, transaction })
            : template.template_data.inputs;
          const nextOutputs = updates.outputs !== undefined
            ? await normalizeAndValidateLines(updates.outputs, 'PRODUCT', { rejectDuplicates: true, transaction })
            : template.template_data.outputs;
          const wastagePct = updates.expected_wastage_percent !== undefined
            ? Number(updates.expected_wastage_percent || 0)
            : Number(template.template_data.expected_wastage_percent || 0);

          patch.template_data = {
            ...template.template_data,
            inputs: nextInputs,
            outputs: nextOutputs,
            ...(wastagePct > 0 ? { expected_wastage_percent: roundQty(wastagePct) } : {}),
          };
        }

        // Updating ConversionTemplate NEVER mutates historical ConversionRecord rows
        await template.update(patch, { transaction });
        return {
          success: true,
          data: template,
          message: 'Template updated successfully',
        };
      });
    },

    async setTemplateStatus(id, status, userId = null) {
      const nextStatus = String(status || '').trim().toUpperCase();
      if (!['ACTIVE', 'INACTIVE'].includes(nextStatus)) {
        throw new ConversionDomainError('Status must be ACTIVE or INACTIVE', 400, 'INVALID_TEMPLATE_STATUS');
      }
      return this.updateTemplate(id, { status: nextStatus }, userId);
    },

    async deleteTemplate(id, deletedBy = null) {
      const template = await ConversionTemplate.findByPk(id);
      if (!template) {
        throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
      }
      await template.update({ status: 'ARCHIVED', deleted_by: deletedBy });
      await template.destroy();
      return { success: true, message: 'Template archived successfully' };
    },

    // =========================================================================
    // SIDE B — PREVIEW REQUIREMENTS & EXECUTE PRODUCTION
    // =========================================================================
    async checkStock({ sku, item_type = null, fk_id = null, variant_id = null }) {
      if (!sku && !fk_id && !variant_id) {
        throw new ConversionDomainError('sku, fk_id, or variant_id is required', 400, 'MISSING_STOCK_QUERY');
      }
      return inventoryCoreApi.getSkuOrVariantAvailability({
        sku,
        itemType: item_type,
        fkId: fk_id,
        variantId: variant_id,
      });
    },

    /**
     * Calculates scaled raw-material requirements and expected product outputs
     * for either:
     * - Single template: { template_id, target_output_qty, multiplier }
     * - Multi-template plan: { production_plan: [{ template_id, quantity, target_output_qty }] }
     *
     * Negative or insufficient stock NEVER blocks execution (feasible: true,
     * can_execute: true); shortages and negative post-production balances are
     * surfaced transparently for operator visibility.
     */
    async previewProduction(payload = {}) {
      let planItems = [];
      if (Array.isArray(payload.production_plan) && payload.production_plan.length > 0) {
        planItems = payload.production_plan;
      } else if (payload.template_id) {
        planItems = [
          {
            template_id: payload.template_id,
            target_output_qty: payload.target_output_qty,
            quantity: payload.multiplier ?? payload.quantity ?? 1,
          },
        ];
      } else {
        throw new ConversionDomainError('template_id or production_plan is required', 400, 'PLAN_REQUIRED');
      }

      const materialRequirements = new Map();
      const productOutputs = new Map();
      const templateDetails = [];

      for (const item of planItems) {
        const template = await ConversionTemplate.findByPk(item.template_id);
        if (!template) {
          throw new ConversionDomainError(`Template ${item.template_id} not found`, 404, 'TEMPLATE_NOT_FOUND');
        }

        const baseOutputQty = computeBaseOutputQty(template.template_data);
        let scaleFactor;
        if (item.target_output_qty != null && Number(item.target_output_qty) > 0) {
          scaleFactor = Number(item.target_output_qty) / baseOutputQty;
        } else {
          scaleFactor = Number(item.quantity ?? item.multiplier ?? 0);
        }

        if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
          throw new ConversionDomainError(
            'Production quantity / multiplier must be greater than zero',
            400,
            'INVALID_PRODUCTION_QUANTITY',
          );
        }

        const templateWastagePct = Number(template.template_data?.expected_wastage_percent || 0);

        for (const input of template.template_data.inputs || []) {
          const baseScaled = mulQty(input.qty, scaleFactor);
          const lineWastagePct = Number(input.wastage_percent ?? templateWastagePct ?? 0);
          const wastageQty = lineWastagePct > 0 ? mulQty(baseScaled, lineWastagePct / 100) : 0;
          const totalRequired = addQty(baseScaled, wastageQty);
          const key = `${String(input.item_type || 'MATERIAL').toUpperCase()}:${input.fk_id || input.variant_id || input.sku}`;

          const existing = materialRequirements.get(key) || {
            sku: input.sku,
            item_type: String(input.item_type || 'MATERIAL').toUpperCase(),
            item_name: input.item_name,
            unit: input.unit || 'pcs',
            fk_id: input.fk_id || null,
            variant_id: input.variant_id || null,
            base_qty: 0,
            wastage_percent: lineWastagePct,
            wastage_qty: 0,
            qty: 0,
          };
          existing.base_qty = addQty(existing.base_qty, baseScaled);
          existing.wastage_qty = addQty(existing.wastage_qty, wastageQty);
          existing.qty = addQty(existing.qty, totalRequired);
          materialRequirements.set(key, existing);
        }

        for (const output of template.template_data.outputs || []) {
          const producedQty = mulQty(output.qty, scaleFactor);
          const key = `${String(output.item_type || 'PRODUCT').toUpperCase()}:${output.fk_id || output.variant_id || output.sku}`;

          const existing = productOutputs.get(key) || {
            sku: output.sku,
            item_type: String(output.item_type || 'PRODUCT').toUpperCase(),
            item_name: output.item_name,
            unit: output.unit || 'pcs',
            fk_id: output.fk_id || null,
            variant_id: output.variant_id || null,
            cost: roundMoney(output.cost || 0),
            qty: 0,
          };
          existing.qty = addQty(existing.qty, producedQty);
          productOutputs.set(key, existing);
        }

        templateDetails.push({
          template_id: template.id,
          template_name: template.template_name,
          status: template.status,
          base_output_qty: baseOutputQty,
          scale_factor: roundQty(scaleFactor),
          target_output_qty: roundQty(baseOutputQty * scaleFactor),
          quantity: roundQty(scaleFactor),
        });
      }

      const materialAvailability = [];
      let hasShortage = false;

      for (const mat of materialRequirements.values()) {
        const stock = await inventoryCoreApi.getSkuOrVariantAvailability({
          sku: mat.sku,
          itemType: mat.item_type,
          fkId: mat.fk_id,
          variantId: mat.variant_id,
        });
        const available = roundQty(stock.available_qty || 0);
        const owned = roundQty(stock.owned_qty || 0);
        const shortage = available < mat.qty ? subQty(mat.qty, available) : 0;
        const sufficient = available >= mat.qty;
        if (!sufficient) hasShortage = true;

        materialAvailability.push({
          sku: mat.sku,
          item_type: mat.item_type,
          item_name: mat.item_name,
          unit: mat.unit || stock.unit || 'pcs',
          fk_id: mat.fk_id,
          variant_id: mat.variant_id,
          base_required: mat.base_qty,
          wastage_percent: mat.wastage_percent,
          wastage_qty: mat.wastage_qty,
          required: mat.qty,
          owned,
          available,
          projected_remaining: subQty(available, mat.qty),
          shortage,
          sufficient,
          // Keep feasible: true so negative stock never blocks production,
          // while sufficient & shortage expose exact deficit to the UI.
          feasible: true,
        });
      }

      const outputDetails = [];
      for (const out of productOutputs.values()) {
        const stock = await inventoryCoreApi.getSkuOrVariantAvailability({
          sku: out.sku,
          itemType: out.item_type,
          fkId: out.fk_id,
          variantId: out.variant_id,
        });
        const available = roundQty(stock.available_qty || 0);
        outputDetails.push({
          ...out,
          current_available: available,
          projected_available: addQty(available, out.qty),
        });
      }

      return {
        success: true,
        data: {
          materials: materialAvailability,
          products: outputDetails,
          templates: templateDetails,
          has_shortage: hasShortage,
          can_execute: true,
          feasible: true,
          summary: {
            total_materials: materialAvailability.length,
            total_products: outputDetails.length,
            total_templates: templateDetails.length,
            shortage_materials_count: materialAvailability.filter((m) => !m.sufficient).length,
          },
        },
      };
    },

    /**
     * Executes single conversion or multi-template production atomically inside
     * one DB transaction with full idempotency protection and negative-stock support.
     */
    async executeProduction(payload = {}, { idempotencyKey = null, userId = null } = {}) {
      const cleanKey = String(idempotencyKey || payload.idempotency_key || '').trim() || null;
      const effectiveUser = userId ?? payload.created_by ?? null;

      return sequelize.transaction(async (transaction) => {
        const replayBeforeLock = await IdempotencyService.findReplay({
          operation: 'EXECUTE_CONVERSION',
          idempotencyKey: cleanKey,
          payload,
          transaction,
        });
        if (replayBeforeLock?.response_snapshot) {
          return { ...replayBeforeLock.response_snapshot, replayed: true };
        }

        // Branch 1: Multi-template production_plan (e.g. POST /production/execute)
        const isBulkPlan = Array.isArray(payload.production_plan) && payload.production_plan.length > 0;
        let resolvedInputs = [];
        let resolvedOutputs = [];
        let expectedInputs = [];
        let expectedOutputs = [];
        let templateMetaList = [];
        let primaryTemplateId = payload.template_id ? Number(payload.template_id) : null;
        let primaryTemplateName = payload.template_name || null;

        if (isBulkPlan) {
          for (const plan of payload.production_plan) {
            const tpl = await ConversionTemplate.findByPk(plan.template_id, { transaction });
            if (!tpl) {
              throw new ConversionDomainError(`Template ${plan.template_id} not found`, 404, 'TEMPLATE_NOT_FOUND');
            }
            if (tpl.status !== 'ACTIVE') {
              throw new ConversionDomainError(
                `Template "${tpl.template_name}" is ${tpl.status} and cannot be executed`,
                409,
                'TEMPLATE_INACTIVE',
              );
            }
          }
          const preview = await this.previewProduction({ production_plan: payload.production_plan });
          expectedInputs = preview.data.materials.map((m) => ({
            sku: m.sku,
            variant_id: m.variant_id,
            fk_id: m.fk_id,
            item_type: m.item_type,
            item_name: m.item_name,
            qty: m.required,
            unit: m.unit,
          }));
          expectedOutputs = preview.data.products.map((p) => ({
            sku: p.sku,
            variant_id: p.variant_id,
            fk_id: p.fk_id,
            item_type: p.item_type,
            item_name: p.item_name,
            qty: p.qty,
            unit: p.unit,
            cost: p.cost,
          }));
          resolvedInputs = await normalizeAndValidateLines(
            Array.isArray(payload.inputs) && payload.inputs.length ? payload.inputs : expectedInputs,
            'MATERIAL',
            { transaction },
          );
          resolvedOutputs = await normalizeAndValidateLines(
            Array.isArray(payload.outputs) && payload.outputs.length ? payload.outputs : expectedOutputs,
            'PRODUCT',
            { transaction },
          );
          templateMetaList = preview.data.templates;
        } else {
          // Branch 2: Single template (with optional target_output_qty / multiplier / manual adjustments) or ad-hoc lines
          let template = null;
          if (primaryTemplateId) {
            template = await ConversionTemplate.findByPk(primaryTemplateId, { transaction });
            if (!template) {
              throw new ConversionDomainError(`Template ${primaryTemplateId} not found`, 404, 'TEMPLATE_NOT_FOUND');
            }
            if (template.status !== 'ACTIVE') {
              throw new ConversionDomainError(
                `Template "${template.template_name}" is ${template.status} and cannot be executed`,
                409,
                'TEMPLATE_INACTIVE',
              );
            }
            primaryTemplateName = template.template_name;

            const preview = await this.previewProduction({
              template_id: primaryTemplateId,
              target_output_qty: payload.target_output_qty,
              multiplier: payload.multiplier ?? payload.quantity ?? 1,
            });
            expectedInputs = preview.data.materials.map((m) => ({
              sku: m.sku,
              variant_id: m.variant_id,
              fk_id: m.fk_id,
              item_type: m.item_type,
              item_name: m.item_name,
              qty: m.required,
              unit: m.unit,
            }));
            expectedOutputs = preview.data.products.map((p) => ({
              sku: p.sku,
              variant_id: p.variant_id,
              fk_id: p.fk_id,
              item_type: p.item_type,
              item_name: p.item_name,
              qty: p.qty,
              unit: p.unit,
              cost: p.cost,
            }));
            templateMetaList = preview.data.templates;
          }

          const rawInputs = Array.isArray(payload.inputs) && payload.inputs.length ? payload.inputs : expectedInputs;
          const rawOutputs = Array.isArray(payload.outputs) && payload.outputs.length ? payload.outputs : expectedOutputs;

          if (!rawInputs.length || !rawOutputs.length) {
            throw new ConversionDomainError('inputs and outputs are required', 400, 'EMPTY_LINES');
          }

          resolvedInputs = await normalizeAndValidateLines(rawInputs, 'MATERIAL', { transaction });
          resolvedOutputs = await normalizeAndValidateLines(rawOutputs, 'PRODUCT', { transaction });
        }

        // Acquire deterministic global locks via Inventory Core
        const allMovements = [
          ...resolvedInputs.map((i) => ({ ...i, movement_type: 'OUT' })),
          ...resolvedOutputs.map((o) => ({ ...o, movement_type: 'IN' })),
        ];
        await inventoryCoreApi.lockAndValidateMovements(allMovements, transaction);

        // Re-check idempotency after acquiring catalog locks to prevent concurrent duplicate commits
        const replayAfterLock = await IdempotencyService.findReplay({
          operation: 'EXECUTE_CONVERSION',
          idempotencyKey: cleanKey,
          payload,
          transaction,
        });
        if (replayAfterLock?.response_snapshot) {
          return { ...replayAfterLock.response_snapshot, replayed: true };
        }

        const now = new Date();
        const yyyymmdd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        const rand = Math.random().toString(36).slice(2, 9).toUpperCase();
        const refPrefix = isBulkPlan ? 'PROD' : 'CONV';
        const executionRef = `${refPrefix}-${yyyymmdd}-${rand}`;

        // Step 1: Consume raw materials (OUT movements + FIFO batch allocations + UNMATCHED deficit)
        const {
          outMovements,
          totalCost: totalInputCost,
          matchedQty,
          unmatchedQty,
        } = await inventoryCoreApi.consumeFIFO(resolvedInputs, {
          transaction,
          batchNumber: executionRef,
          source: 'PRODUCTION',
          buildDescription: () =>
            isBulkPlan
              ? `Used in daily production: ${executionRef}`
              : `Spent in conversion: ${executionRef}`,
          createdBy: effectiveUser,
        });

        // Step 2: Derive unit cost for outputs when not explicitly supplied
        const totalOutputUnits = roundQty(resolvedOutputs.reduce((s, o) => s + o.qty, 0));
        const outputsWithCost = resolvedOutputs.map((o) => ({
          ...o,
          cost:
            Number(o.cost) > 0
              ? roundMoney(o.cost)
              : totalOutputUnits > 0
                ? roundMoney(totalInputCost / totalOutputUnits)
                : 0,
        }));

        // Step 3: Produce finished products (IN movements)
        const { inMovements } = await inventoryCoreApi.produceStock(outputsWithCost, {
          transaction,
          batchNumber: executionRef,
          source: 'PRODUCTION',
          buildDescription: () =>
            isBulkPlan
              ? `Produced in daily production: ${executionRef}`
              : `Produced in conversion: ${executionRef}`,
          createdBy: effectiveUser,
        });

        // Step 4: Refresh current stock cache inside the same transaction
        await inventoryCoreApi.refreshCurrentValues([...outMovements, ...inMovements], { transaction });

        // Compute wastage / variance metadata for auditability
        const inputVariances = resolvedInputs.map((actual) => {
          const exp = expectedInputs.find(
            (e) => e.item_type === actual.item_type && Number(e.fk_id) === Number(actual.fk_id),
          );
          return {
            sku: actual.sku,
            variant_id: actual.variant_id,
            fk_id: actual.fk_id,
            expected_qty: exp ? exp.qty : actual.qty,
            actual_qty: actual.qty,
            variance_qty: exp ? subQty(actual.qty, exp.qty) : 0,
            unit: actual.unit,
          };
        });

        const outputVariances = outputsWithCost.map((actual) => {
          const exp = expectedOutputs.find(
            (e) => e.item_type === actual.item_type && Number(e.fk_id) === Number(actual.fk_id),
          );
          return {
            sku: actual.sku,
            variant_id: actual.variant_id,
            fk_id: actual.fk_id,
            expected_qty: exp ? exp.qty : actual.qty,
            actual_qty: actual.qty,
            variance_qty: exp ? subQty(actual.qty, exp.qty) : 0,
            unit: actual.unit,
          };
        });

        const createdRecords = [];
        if (isBulkPlan && payload.production_plan.length > 1) {
          for (const plan of payload.production_plan) {
            const tpl = await ConversionTemplate.findByPk(plan.template_id, { transaction });
            if (!tpl) continue;
            const factor = Number(plan.quantity ?? plan.multiplier ?? 1);
            const rec = await ConversionRecord.create(
              {
                conversion_ref: `${executionRef}-T${tpl.id}`,
                template_id: tpl.id,
                template_name: tpl.template_name,
                inputs: (tpl.template_data.inputs || []).map((i) => ({ ...i, qty: mulQty(i.qty, factor) })),
                outputs: (tpl.template_data.outputs || []).map((o) => ({ ...o, qty: mulQty(o.qty, factor) })),
                total_input_cost: roundMoney(totalInputCost / payload.production_plan.length),
                notes: payload.notes || `Daily production batch: ${executionRef}`,
                production_metadata: {
                  batch_ref: executionRef,
                  scale_factor: roundQty(factor),
                  matched_fifo_qty: matchedQty,
                  unmatched_fifo_qty: unmatchedQty,
                },
                status: 'COMPLETED',
                created_by: effectiveUser,
              },
              { transaction },
            );
            createdRecords.push(rec);
          }
        } else {
          const singlePlanTpl = isBulkPlan ? templateMetaList[0] : null;
          const rec = await ConversionRecord.create(
            {
              conversion_ref: isBulkPlan && singlePlanTpl ? `${executionRef}-T${singlePlanTpl.template_id}` : executionRef,
              template_id: primaryTemplateId || singlePlanTpl?.template_id || null,
              template_name: primaryTemplateName || singlePlanTpl?.template_name || 'Direct Conversion',
              inputs: resolvedInputs,
              outputs: outputsWithCost,
              total_input_cost: totalInputCost,
              notes: payload.notes || null,
              production_metadata: {
                scale_factor: templateMetaList[0]?.scale_factor || 1,
                expected_inputs: expectedInputs,
                expected_outputs: expectedOutputs,
                input_variances: inputVariances,
                output_variances: outputVariances,
                wastage_notes: payload.wastage_notes || null,
                matched_fifo_qty: matchedQty,
                unmatched_fifo_qty: unmatchedQty,
              },
              status: 'COMPLETED',
              created_by: effectiveUser,
            },
            { transaction },
          );
          createdRecords.push(rec);
        }

        const responsePayload = isBulkPlan
          ? {
              success: true,
              data: {
                production_ref: executionRef,
                materials_consumed: resolvedInputs.length,
                products_produced: outputsWithCost.length,
                templates_used: templateMetaList.length,
                movements_created: outMovements.length + inMovements.length,
                matched_fifo_qty: matchedQty,
                unmatched_fifo_qty: unmatchedQty,
                total_input_cost: totalInputCost,
                conversion_records: createdRecords.length,
                record: createdRecords[0]?.toJSON ? createdRecords[0].toJSON() : createdRecords[0],
              },
              message: 'Production executed successfully',
            }
          : {
              success: true,
              data: {
                conversion_record: createdRecords[0]?.toJSON ? createdRecords[0].toJSON() : createdRecords[0],
                conversion_ref: createdRecords[0]?.conversion_ref || executionRef,
                movements_created: outMovements.length + inMovements.length,
                matched_fifo_qty: matchedQty,
                unmatched_fifo_qty: unmatchedQty,
                total_input_cost: totalInputCost,
              },
              message: 'Conversion executed successfully',
            };

        if (cleanKey) {
          await IdempotencyService.record({
            operation: 'EXECUTE_CONVERSION',
            idempotencyKey: cleanKey,
            payload,
            referenceType: 'CONVERSION',
            referenceId: createdRecords[0]?.id || executionRef,
            responseSnapshot: responsePayload,
            transaction,
          });
        }

        return { ...responsePayload, replayed: false };
      });
    },

    async listRecords({ page = 1, limit = 20, status = 'COMPLETED', date_from, date_to } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 20));
      const offset = (safePage - 1) * safeLimit;
      const where = {};

      if (status && String(status).toUpperCase() !== 'ALL') {
        where.status = String(status).toUpperCase();
      }
      if (date_from || date_to) {
        where.createdAt = {};
        if (date_from) where.createdAt[Op.gte] = new Date(date_from);
        if (date_to) where.createdAt[Op.lte] = new Date(`${date_to}T23:59:59.999Z`);
      }

      const { rows, count } = await ConversionRecord.findAndCountAll({
        where,
        limit: safeLimit,
        offset,
        order: [['createdAt', 'DESC']],
        include: [
          {
            model: ConversionTemplate,
            as: 'template',
            attributes: ['id', 'template_name', 'status'],
            required: false,
            paranoid: false,
          },
        ],
      });

      return {
        success: true,
        data: rows,
        total: count,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(count / safeLimit) || 1,
      };
    },

    async getRecordById(id) {
      const record = await ConversionRecord.findByPk(id, {
        include: [
          {
            model: ConversionTemplate,
            as: 'template',
            attributes: ['id', 'template_name', 'description', 'status'],
            required: false,
            paranoid: false,
          },
        ],
      });
      if (!record) {
        throw new ConversionDomainError('Conversion record not found', 404, 'RECORD_NOT_FOUND');
      }
      return { success: true, data: record };
    },
  };
}
