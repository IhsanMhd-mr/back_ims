import StockRepo from '../repositories/stock.repository.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';
import { Op } from 'sequelize';
import { ItemSale } from '../models/item-sale.model.js';
import { lockAndValidateInventoryMovements } from '../services/productInventory.service.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import IdempotencyService from '../core/idempotency.service.js';
import { parseUserQty3, roundUnitCost } from '../core/precision.js';

const StockController = {
    create: async (req, res) => {
        const t = await Stock.sequelize.transaction();
        try {
            const payload = req.body || {};
            const entry = { ...payload, item_type: String(payload.item_type || 'PRODUCT').toUpperCase() };
            if (String(entry.source || '').toUpperCase() === 'OPENING_STOCK') {
                const err = new Error('Initial stock must be recorded via POST /stock/opening');
                err.status = 400;
                err.code = 'USE_OPENING_STOCK_ENDPOINT';
                throw err;
            }
            if (entry.qty !== undefined) {
                entry.qty = parseUserQty3(entry.qty, 'qty', { allowZero: false });
            }
            entry.fk_id = Number(entry.fk_id || entry.material_id || entry.product_id || 0);
            if (!entry.fk_id) throw new Error('Stock entry requires fk_id, product_id, or material_id');
            entry.createdBy = req.user?.id ?? entry.createdBy ?? null;
            await lockAndValidateInventoryMovements([entry], t);
            const created = await Stock.create(entry, { transaction: t });
            await t.commit();
            await refreshCurrentValueBulk([created]).catch((error) => console.error('Refresh error:', error));
            return res.status(201).json({ success: true, data: created, message: 'Stock created successfully' });
        } catch (err) {
            if (!t.finished) await t.rollback();
            return res.status(err.status || 500).json({ success: false, message: err.message, code: err.code, details: err.details });
        }
    },

    /**
     * POST /stock/opening — One-time Initial Stock entry (ADMIN / SUPER_ADMIN only).
     * Idempotent, row-locked via InventoryCoreService.lockCatalogIdentities,
     * and guarded against any prior active ledger movements or duplicate OPENING_STOCK.
     */
    createOpeningStock: async (req, res) => {
        const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotency_key || '').trim();
        if (!idempotencyKey) {
            return res.status(400).json({
                success: false,
                code: 'IDEMPOTENCY_KEY_REQUIRED',
                message: 'Idempotency-Key header is required for initial stock entry',
            });
        }

        const t = await Stock.sequelize.transaction();
        try {
            const body = req.body || {};
            const itemType = String(body.item_type || 'MATERIAL').toUpperCase();
            if (!['MATERIAL', 'PRODUCT'].includes(itemType)) {
                const err = new Error('item_type must be MATERIAL or PRODUCT');
                err.status = 400;
                err.code = 'INVALID_ITEM_TYPE';
                throw err;
            }
            const fkId = Number(body.fk_id || body.material_id || body.product_id || 0);
            if (!Number.isInteger(fkId) || fkId <= 0) {
                const err = new Error('A valid fk_id is required');
                err.status = 400;
                err.code = 'INVALID_ITEM_ID';
                throw err;
            }
            const qty = parseUserQty3(body.qty ?? body.quantity, 'Initial quantity', { allowZero: false });
            const canonicalPayload = {
                item_type: itemType,
                fk_id: fkId,
                qty,
                unit_cost: body.unit_cost != null && String(body.unit_cost).trim() !== '' ? roundUnitCost(body.unit_cost) : null,
                date: body.date ? String(body.date).slice(0, 10) : null,
                batch_number: body.batch_number ? String(body.batch_number).trim() : null,
            };

            const preReplay = await IdempotencyService.findReplay({
                operation: 'OPENING_STOCK',
                idempotencyKey,
                payload: canonicalPayload,
                transaction: t,
            });
            if (preReplay) {
                const existing = await Stock.findByPk(preReplay.reference_id, { transaction: t });
                await t.commit();
                return res.status(200).json({ success: true, replayed: true, data: existing, message: 'Initial stock replayed from idempotency key' });
            }

            const { materials, products } = await InventoryCoreService.lockCatalogIdentities(
                [{ item_type: itemType, fk_id: fkId }],
                t,
            );
            const catalogItem = itemType === 'MATERIAL' ? materials[0] : products[0];

            const postReplay = await IdempotencyService.findReplay({
                operation: 'OPENING_STOCK',
                idempotencyKey,
                payload: canonicalPayload,
                transaction: t,
            });
            if (postReplay) {
                const existing = await Stock.findByPk(postReplay.reference_id, { transaction: t });
                await t.commit();
                return res.status(200).json({ success: true, replayed: true, data: existing, message: 'Initial stock replayed from idempotency key' });
            }

            const existingOpening = await Stock.findOne({
                where: { item_type: itemType, fk_id: fkId, source: 'OPENING_STOCK', status: 'ACTIVE' },
                transaction: t,
            });
            if (existingOpening) {
                const err = new Error('Initial stock has already been recorded for this item.');
                err.status = 409;
                err.code = 'OPENING_STOCK_ALREADY_EXISTS';
                throw err;
            }

            const priorMovementCount = await Stock.count({
                where: { item_type: itemType, fk_id: fkId, status: 'ACTIVE' },
                transaction: t,
            });
            if (priorMovementCount > 0) {
                const err = new Error('This item already has active stock movements. Use GRN or Stock Adjustment for subsequent changes.');
                err.status = 409;
                err.code = 'ITEM_ALREADY_HAS_LEDGER_MOVEMENTS';
                throw err;
            }

            const resolvedCost = canonicalPayload.unit_cost !== null
                ? canonicalPayload.unit_cost
                : roundUnitCost(catalogItem?.cost || 0);
            const dateStr = canonicalPayload.date || new Date().toISOString().slice(0, 10);

            const created = await Stock.create({
                item_type: itemType,
                fk_id: fkId,
                sku: catalogItem.sku,
                variant_id: catalogItem.variant_id,
                item_name: catalogItem.name,
                batch_number: canonicalPayload.batch_number || `OPEN-${catalogItem.variant_id}`,
                description: body.description ? String(body.description).trim() : `Initial opening stock for ${catalogItem.variant_id}`,
                cost: resolvedCost,
                date: dateStr,
                qty,
                unit: catalogItem.unit || 'pcs',
                movement_type: 'IN',
                source: 'OPENING_STOCK',
                entry_kind: 'ORIGINAL',
                status: 'ACTIVE',
                approver_id: req.user?.id ?? null,
                createdBy: req.user?.id ?? null,
            }, { transaction: t });

            await IdempotencyService.record({
                operation: 'OPENING_STOCK',
                idempotencyKey,
                payload: canonicalPayload,
                referenceType: 'STOCK',
                referenceId: created.id,
                transaction: t,
            });

            await t.commit();
            await refreshCurrentValueBulk([created]).catch((error) => console.error('Refresh error:', error));
            return res.status(201).json({ success: true, replayed: false, data: created, message: 'Initial stock recorded successfully' });
        } catch (err) {
            if (!t.finished) await t.rollback();
            if (err?.name === 'SequelizeUniqueConstraintError') {
                return res.status(409).json({
                    success: false,
                    code: 'OPENING_STOCK_ALREADY_EXISTS',
                    message: 'Initial stock has already been recorded for this item.',
                });
            }
            return res.status(err.status || 500).json({ success: false, message: err.message, code: err.code, details: err.details });
        }
    },

    // Bulk create multiple stock entries with validation and variant->material/product resolution
    // Accepts either: an array body, { items: [...] }, or a GRN payload { type: 'grn', supplier, grn_date, lines: [...] }
    bulkCreate: async (req, res) => {
        try {
            const rawBody = req.body || {};
            const isArrayBody = Array.isArray(rawBody);
            const payload = isArrayBody ? { items: rawBody } : { ...rawBody };
            const normalizedPayloadType = payload.type ? String(payload.type).toUpperCase() : null;
            const isGrnPayload = !isArrayBody && (normalizedPayloadType === 'GRN' || Array.isArray(payload.lines));

            // Normalize item list from payload
            let items = [];
            if (isArrayBody) items = rawBody;
            else if (Array.isArray(payload.items)) items = payload.items;
            else if (Array.isArray(payload.lines)) items = payload.lines;

            if (!items.length)
                return res.status(400).json({ success: false, message: 'items/lines array required' });

            const t = await Stock.sequelize.transaction();
            try {
                const prepared = [];

                for (const raw of items) {
                    const it = { ...raw };

                    // Normalize alt names (GRN imports)
                    if (it.purchase_cost != null && it.cost == null) it.cost = it.purchase_cost;
                    if (it.batch_no != null && it.batch_number == null) it.batch_number = it.batch_no;

                    // Item type: GRN payloads default to MATERIAL but allow both MATERIAL and PRODUCT
                    it.item_type = String(it.item_type || (isGrnPayload ? 'MATERIAL' : 'PRODUCT')).toUpperCase();
                    if (!['PRODUCT', 'MATERIAL'].includes(it.item_type))
                        throw new Error(`Invalid item_type: ${it.item_type}`);
                    if (String(it.source || '').toUpperCase() === 'OPENING_STOCK') {
                        const openErr = new Error('Initial stock must be recorded via POST /stock/opening');
                        openErr.status = 400;
                        openErr.code = 'USE_OPENING_STOCK_ENDPOINT';
                        throw openErr;
                    }

                    // Select Model
                    const Model = it.item_type === 'MATERIAL'
                        ? Stock.sequelize.models.Material
                        : Stock.sequelize.models.Product;

                    let fk_id = Number(it.fk_id || it.material_id || it.product_id) || null;
                    let record = null;
                    let item_name = it.item_name || it.material_name || it.product_name || null;

                    if (fk_id) {
                        record = await Model.findByPk(fk_id, { transaction: t });
                        if (record) {
                            item_name = item_name || record.dataValues.name;
                            if (!it.unit) it.unit = record.dataValues.unit;
                            if (!it.variant_id) it.variant_id = record.dataValues.variant_id;
                        }
                    }

                    // 1) Resolve by VARIANT_ID
                    if (!fk_id && it.variant_id) {
                        record = await Model.findOne({ where: { variant_id: it.variant_id }, transaction: t });
                        if (record) {
                            fk_id = record.id;
                            item_name = item_name || record.dataValues.name;
                            if (!it.unit) it.unit = record.dataValues.unit;
                        }
                    }

                    // 2) Resolve by SKU
                    const skuValue =
                        it.sku ||
                        it.material_sku ||
                        it.material_code ||
                        it.product_sku ||
                        it.product_code ||
                        record?.dataValues?.sku;
                    if (!fk_id && skuValue) {
                        record = await Model.findOne({ where: { sku: skuValue }, transaction: t });
                        if (record) {
                            fk_id = record.id;
                            item_name = item_name || record.dataValues.name;
                            if (!it.unit) it.unit = record.dataValues.unit;
                            if (!it.variant_id) it.variant_id = record.dataValues.variant_id;
                        }
                    }

                    if (!fk_id)
                        throw new Error('Unable to resolve fk_id for item (sku/variant missing)');

                    // Validate qty (up to 3 decimal places for user entry)
                    it.qty = parseUserQty3(it.qty, 'qty', { allowZero: false });

                    // Cost normalization
                    it.cost = it.cost != null && !isNaN(Number(it.cost)) ? Number(it.cost) : 0;

                    if (!skuValue)
                        throw new Error('sku (or material_sku/material_code) required');

                    // Description
                    if (!it.description) {
                        if (payload.description) it.description = String(payload.description);
                        else if (it.material_name || it.product_name) it.description = it.material_name || it.product_name;
                        else if (normalizedPayloadType || payload.supplier || payload.vendor)
                            it.description = `${normalizedPayloadType || 'GRN'} ${payload.supplier || payload.vendor || ''}`.trim();
                    }

                    // Date normalization
                    const dateRaw = it.date || payload.grn_date || payload.date;
                    if (dateRaw) {
                        const d = new Date(dateRaw);
                        if (isNaN(d.getTime())) throw new Error(`Invalid date: ${dateRaw}`);
                        it.date = d.toISOString().split('T')[0];
                    } else {
                        it.date = new Date().toISOString().split('T')[0];
                    }

                    // Warehouse -> tags
                    if (!it.tags && it.warehouse) it.tags = String(it.warehouse);

                    // Map allowed fields
                    const allowed = ['item_type', 'fk_id', 'sku', 'variant_id', 'batch_number', 'description', 'cost', 'date', 'qty', 'unit', 'tags', 'approver_id', 'status', 'createdBy', 'updatedBy', 'deletedBy', 'movement_type', 'source', 'item_name'];
                    const entry = {};
                    for (const k of allowed) if (Object.prototype.hasOwnProperty.call(it, k)) entry[k] = it[k];

                    // Set defaults
                    if (!entry.sku) entry.sku = skuValue;
                    entry.fk_id = fk_id;
                    entry.item_type = it.item_type;
                    entry.item_name = item_name || 'Unknown Item';
                    if (!entry.unit && it.unit) entry.unit = it.unit;

                    const parsedCreatedBy = Number(it.createdBy ?? payload.createdBy);
                    entry.createdBy = req.user?.id || (Number.isInteger(parsedCreatedBy) && parsedCreatedBy > 0 ? parsedCreatedBy : null);

                    // Movement defaults
                    if (!entry.movement_type) entry.movement_type = 'IN';
                    if (isGrnPayload) {
                        entry.source = 'PURCHASE';
                    } else if (!entry.source) {
                        entry.source = entry.item_type === 'PRODUCT' ? 'PRODUCTION' : 'PURCHASE';
                    }
                    prepared.push(entry);
                }

                await lockAndValidateInventoryMovements(prepared, t);
                const created = await Stock.bulkCreate(prepared, { transaction: t, returning: true });
                await t.commit();

                // Refresh current values for all affected items
                await refreshCurrentValueBulk(created).catch(err => console.error('Refresh error:', err));

                return res.status(201).json({ success: true, data: created, message: `${created.length} stock records created` });
            } catch (innerErr) {
                await t.rollback();
                return res.status(innerErr.status || 500).json({
                    success: false,
                    ...(innerErr.code ? { code: innerErr.code } : {}),
                    message: innerErr.message,
                });
            }
        } catch (err) {
            console.error('[StockController.bulkCreate] Error:', err);
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    getAll: async (req, res) => {
        try {
            const page = Number(req.query.page) || 1;
            const limit = Number(req.query.limit) || 20;
            const filters = {};
            if (req.query.status) filters.status = req.query.status;
            if (req.query.item_type) filters.item_type = req.query.item_type;
            if (req.query.fk_id) filters.fk_id = Number(req.query.fk_id);
            if (req.query.sku) filters.sku = req.query.sku;
            if (req.query.variant_id) filters.variant_id = req.query.variant_id;
            if (req.query.movement_type) filters.movement_type = req.query.movement_type; // 'in' or 'out'
            if (req.query.source) filters.source = req.query.source; // 'purchase', 'sales', 'adjustment', 'return', 'opening_stock'
            if (req.query.date) filters.date = req.query.date; // DATEONLY format: 2025-12-05
            // KNOWN_ISSUES N6: pages/Stock.jsx has always sent these, and the
            // controller never read them - the user set a filter and nothing
            // happened, with no error. Only columns that actually exist on
            // stock_records are accepted; there is no `price` column, so
            // price_min/price_max remain unsupported by design.
            if (req.query.batch_number) filters.batch_number = req.query.batch_number;
            if (req.query.tags) filters.tags = req.query.tags;
            if (req.query.cost_min) filters.cost_min = Number(req.query.cost_min);
            if (req.query.cost_max) filters.cost_max = Number(req.query.cost_max);

            // Time period support: accept start/end ISO dates or year+month
            const startRaw = req.query.start || req.query.start_date || null;
            const endRaw = req.query.end || req.query.end_date || null;
            const year = req.query.year ? Number(req.query.year) : null;
            const month = req.query.month ? Number(req.query.month) : null;

            // Note: `getAll` intentionally ignores named `period` shortcuts — use `/stock/period` for that.
            if (year && month) {
                // build start = first day of month, end = last moment of month
                const start = new Date(year, month - 1, 1);
                const end = new Date(year, month, 0);
                end.setHours(23, 59, 59, 999);
                filters.start_date = start.toISOString();
                filters.end_date = end.toISOString();
            } else if (startRaw || endRaw) {
                if (startRaw) filters.start_date = new Date(startRaw).toISOString();
                if (endRaw) {
                    const e = new Date(endRaw);
                    // if user provided a date without time, include full day
                    if (e.getHours() === 0 && e.getMinutes() === 0 && e.getSeconds() === 0) e.setHours(23, 59, 59, 999);
                    filters.end_date = e.toISOString();
                }
            }
            // add more query filters as needed (date, approver_id, etc.)
            const result = await StockRepo.getStocks({ page, limit, filters, order: [['createdAt', 'DESC']] });
            console.log('StockController.getAll ====>> :', result.data.dataValues);
            if (result.success) return res.status(200).json(result);
            // Log details for debugging when repository returns failure
            console.error('[StockController.getAll] repo returned error:', result.message || result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // GET /stock/period - period-aware listing that applies named period shortcuts
    getByPeriod: async (req, res) => {
        try {
            const page = Number(req.query.page) || 1;
            const limit = Number(req.query.limit) || 20;
            const filters = {};
            if (req.query.status) filters.status = req.query.status;
            if (req.query.item_type) filters.item_type = req.query.item_type;
            if (req.query.fk_id) filters.fk_id = Number(req.query.fk_id);
            if (req.query.sku) filters.sku = req.query.sku;
            if (req.query.variant_id) filters.variant_id = req.query.variant_id;
            if (req.query.movement_type) filters.movement_type = req.query.movement_type; // 'in' or 'out'
            if (req.query.source) filters.source = req.query.source; // 'purchase', 'sales', 'adjustment', 'return', 'opening_stock'
            if (req.query.date) filters.date = req.query.date; // DATEONLY format: 2025-12-05

            // apply named periods and asOf via shared helper
            StockController._applyPeriodToFilters(req, filters);

            // if year/month or explicit start/end were provided, the helper won't override them;
            // keep precedence: year/month -> start/end handled by repo if present in filters
            const startRaw = req.query.start || req.query.start_date || null;
            const endRaw = req.query.end || req.query.end_date || null;
            const year = req.query.year ? Number(req.query.year) : null;
            const month = req.query.month ? Number(req.query.month) : null;
            if (year && month) {
                const start = new Date(year, month - 1, 1);
                const end = new Date(year, month, 0);
                end.setHours(23, 59, 59, 999);
                filters.start_date = start.toISOString();
                filters.end_date = end.toISOString();
            } else if (startRaw || endRaw) {
                if (startRaw) filters.start_date = new Date(startRaw).toISOString();
                if (endRaw) {
                    const e = new Date(endRaw);
                    if (e.getHours() === 0 && e.getMinutes() === 0 && e.getSeconds() === 0) e.setHours(23, 59, 59, 999);
                    filters.end_date = e.toISOString();
                }
            }

            // If the user asked for the last_three_months period, return the snapshot-before-window + ledger records
            const period = (req.query.period || '').toString().trim().toLowerCase();
            const asOf = req.query.asOf || req.query.as_of || null;
            if (period === 'last_three_months' || period === 'last3' || period === 'last_three') {
                const view = await StockRepo.getLastThreeMonthsView({ asOf });
                if (!view || !view.success) return res.status(400).json({ success: false, message: view?.message || 'Failed to get last three months view' });
                // snapshotRows is the snapshot before the window; records are ledger rows in the window
                return res.status(200).json({ success: true, snapshotInfo: view.data.snapshotInfo, summary: view.data.snapshotRows, stocks: view.data.records, start: view.data.start, end: view.data.end });
            }

            // Otherwise behave as before: fetch summary then ledger rows
            let summaryResult = null;
            if (year && month) {
                summaryResult = await StockRepo.getMonthlySummary({ year, month });
            } else {
                summaryResult = await StockRepo.getStockSummaryWithSnapshot();
            }
            if (!summaryResult || !summaryResult.success) return res.status(400).json({ success: false, message: summaryResult?.message || 'Failed to get stock summary' });

            const stocksResult = await StockRepo.getStocks({ page, limit, filters, order: [['createdAt', 'DESC']] });
            if (!stocksResult || !stocksResult.success) return res.status(400).json({ success: false, message: stocksResult?.message || 'Failed to get stock records' });

            // Optionally filter summary to a specific product_id if requested
            let summaryData = summaryResult.data || [];
            if (filters.product_id) {
                summaryData = (Array.isArray(summaryData) ? summaryData : []).filter(s => Number(s.product_id) === Number(filters.product_id));
            }

            return res.status(200).json({ success: true, summary: summaryData, stocks: stocksResult.data, meta: stocksResult.meta });
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    search: async (req, res) => {
        try {
            const searchTerm = req.query.q || req.query.search || '';
            const page = Number(req.query.page) || 1;
            const limit = Number(req.query.limit) || 20;
            const result = await StockRepo.searchStocks({ searchTerm, page, limit });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    getSKUlist: async (req, res) => {
        try {
            const result = await StockRepo.getSKUlist();
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // For stock summary page - grouped SKU list with aggregated quantities
    getSKUlistForSummary: async (req, res) => {
        try {
            const itemType = req.query.item_type ? String(req.query.item_type).toUpperCase() : null;
            const source = req.query.source ? String(req.query.source).toUpperCase() : null;
            const movement_type = req.query.movement_type ? String(req.query.movement_type).toUpperCase() : null;
            const year = req.query.year ? Number(req.query.year) : null;
            const month = req.query.month ? Number(req.query.month) : null;

            const result = await StockRepo.getSKUlistForSummary({
                itemType,
                source,
                movement_type,
                year,
                month
            });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // Get all variants for a grouped SKU to allow selection
    getVariantsByGroupedSKU: async (req, res) => {
        try {
            const sku = req.query.sku ? String(req.query.sku) : null;
            const itemType = req.query.item_type ? String(req.query.item_type).toUpperCase() : null;

            if (!sku) {
                return res.status(400).json({ success: false, message: 'SKU is required' });
            }

            const result = await StockRepo.getVariantsByGroupedSKU({ sku, itemType });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // GET /stock/summary - return aggregated stock per product
    summary: async (req, res) => {
        try {
            const period = (req.query.period || '').toString().trim().toLowerCase();
            const asOf = req.query.asOf || req.query.as_of || null;

            if (period === 'last_three_months' || period === 'last3' || period === 'last_three') {
                const view = await StockRepo.getLastThreeMonthsView({ asOf });
                if (!view || !view.success) return res.status(400).json({ success: false, message: view?.message || 'Failed to get last three months view' });
                return res.status(200).json({ success: true, snapshotInfo: view.data.snapshotInfo, summary: view.data.snapshotRows, stocks: view.data.records, start: view.data.start, end: view.data.end });
            }

            const year = req.query.year ? Number(req.query.year) : null;
            const month = req.query.month ? Number(req.query.month) : null;
            if (year && month) {
                const result = await StockRepo.getMonthlySummary({ year, month });
                if (result.success) return res.status(200).json(result);
                return res.status(400).json(result);
            }

            const startRaw = req.query.start || req.query.start_date || null;
            const endRaw = req.query.end || req.query.end_date || null;
            if (period || startRaw || endRaw) {
                const filters = {};
                if (req.query.product_id) filters.product_id = Number(req.query.product_id);
                if (period) StockController._applyPeriodToFilters(req, filters);
                let start = filters.start_date || (startRaw ? new Date(startRaw).toISOString() : null);
                let end = filters.end_date || null;
                if (endRaw && !filters.end_date) {
                    const e = new Date(endRaw);
                    if (e.getHours() === 0 && e.getMinutes() === 0 && e.getSeconds() === 0) e.setHours(23, 59, 59, 999);
                    end = e.toISOString();
                }
                if (!start || !end) return res.status(400).json({ success: false, message: 'start and end dates required for period summary' });
                const product_id = filters.product_id || null;
                const rangeResult = await StockRepo.getStockSummaryInRange({ start_date: start, end_date: end, product_id });
                if (!rangeResult || !rangeResult.success) return res.status(400).json({ success: false, message: rangeResult?.message || 'Failed to compute range summary' });
                return res.status(200).json({ success: true, summary: rangeResult.data, start, end });
            }

            const result = await StockRepo.getStockSummaryWithSnapshot();
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // POST /stock/adjust - adjust stock with note
    adjust: async (req, res) => {
        try {
            const payload = req.body || {};
            const result = await StockRepo.adjustStock(payload);
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // POST /stock/convert - convert materials to products
    convert: async (req, res) => {
        try {
            const payload = req.body || {};
            const result = await StockRepo.convertMaterialsToProducts(payload);
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // POST /stock/sell - record sale stock reductions
    sell: async (req, res) => {
        return res.status(409).json({
            success: false,
            code: 'DIRECT_SALE_STOCK_DISABLED',
            message: 'Direct sales stock posting is disabled. Create a bill and approve it to record a sale.',
        });
    },

    // POST /stock/milestone - create monthly snapshot (body: { year, month, createdBy })
    createMilestone: async (req, res) => {
        try {
            const payload = req.body || {};
            const result = await StockRepo.createMonthlySummary(payload);
            if (result.success) return res.status(201).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // GET /stock/milestone/:year/:month - retrieve snapshot
    getMilestone: async (req, res) => {
        try {
            const year = Number(req.params.year);
            const month = Number(req.params.month);
            const result = await StockRepo.getMonthlySummary({ year, month });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // GET /stock/last_three_months?asOf=YYYY-MM-DD
    lastThreeMonths: async (req, res) => {
        try {
            const asOf = req.query.asOf || req.query.as_of || null;
            const result = await StockRepo.getLastThreeMonthsView({ asOf });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // helper: support named periods for summary endpoint as well
    _applyPeriodToFilters: (req, filters) => {
        const period = (req.query.period || '').toString().trim().toLowerCase();
        const asOf = req.query.asOf || req.query.as_of || null;
        if (!period) return filters;
        const now = asOf ? new Date(asOf) : new Date();
        let start = null; let end = null;
        switch (period) {
            case 'today':
                start = new Date(now); start.setHours(0, 0, 0, 0);
                end = new Date(now); end.setHours(23, 59, 59, 999);
                break;
            case 'yesterday':
                start = new Date(now); start.setDate(start.getDate() - 1); start.setHours(0, 0, 0, 0);
                end = new Date(start); end.setHours(23, 59, 59, 999);
                break;
            case 'this_month':
            case 'thismonth':
            case 'month':
                start = new Date(now.getFullYear(), now.getMonth(), 1); start.setHours(0, 0, 0, 0);
                end = new Date(now); end.setHours(23, 59, 59, 999);
                break;
            case 'last_three_months':
            case 'last3':
            case 'last_three':
                start = new Date(now); start.setMonth(start.getMonth() - 3); start.setHours(0, 0, 0, 0);
                end = new Date(now); end.setHours(23, 59, 59, 999);
                break;
            case 'this_year':
            case 'year':
                start = new Date(now.getFullYear(), 0, 1); start.setHours(0, 0, 0, 0);
                end = new Date(now); end.setHours(23, 59, 59, 999);
                break;
            default:
                return filters;
        }
        filters.start_date = start.toISOString();
        filters.end_date = end.toISOString();
        return filters;
    },

    getById: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
            const result = await StockRepo.getStockById(id);
            if (!result.success) return res.status(404).json(result);
            return res.status(200).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // GET /stock/statuses - return distinct status values present in stock records
    statuses: async (req, res) => {
        try {
            const statuses = await Stock.findAll({
                attributes: [[Stock.sequelize.fn('DISTINCT', Stock.sequelize.col('status')), 'status']],
                where: { status: { [Op.not]: null } },
                raw: true
            });
            const list = Array.isArray(statuses) ? statuses.map(s => s.status).filter(Boolean) : [];
            return res.status(200).json({ success: true, data: list });
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    update: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
            const payload = req.body || {};
            const result = await StockRepo.updateStock(id, payload);
            if (result.success) return res.status(200).json(result);
            if (result.message === 'Stock not found') return res.status(404).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    statusUpdate: async (req, res) => {
        try {
            const id = Number(req.params.id);
            const statusParam = req.params.params;
            if (!id || !statusParam) return res.status(400).json({ success: false, message: 'Invalid parameters' });
            const status = String(statusParam);
            const result = await StockRepo.updateStockStatus(id, status);
            if (result.success) return res.status(200).json(result);
            if (result.message === 'Stock not found') return res.status(404).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    skus: async (req, res) => {
        try {
            const distinctSkus = await Stock.findAll({
                attributes: [
                    ['sku', 'sku']
                ],
                group: ['sku'],
                raw: true,
                order: [['sku', 'ASC']]
            });
            const list = (Array.isArray(distinctSkus) ? distinctSkus : []).map(item => item.sku).filter(s => s && s.trim());
            return res.status(200).json({ success: true, data: list });
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    remove: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
            const deletedBy = req.body?.deletedBy ?? req.query?.deletedBy ?? null;
            const result = await StockRepo.deleteStock(id, deletedBy);
            if (result.success) return res.status(200).json(result);
            if (result.message === 'Stock not found') return res.status(404).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    adminDelete: async (req, res) => {
        try {
            const id = Number(req.params.id);
            if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
            const result = await StockRepo.hardDeleteStock(id);
            if (result.success) return res.status(200).json(result);
            if (result.message === 'Stock not found') return res.status(404).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    },

    // Item Monthly Summary - Grouped by variant/item with monthly breakdown
    itemMonthlySummary: async (req, res) => {
        try {
            const year = req.query.year ? Number(req.query.year) : null;
            const month = req.query.month ? Number(req.query.month) : null;
            const itemType = req.query.item_type ? String(req.query.item_type).toUpperCase() : null;
            const page = Number(req.query.page) || 1;
            const limit = Number(req.query.limit) || 20;

            const result = await StockRepo.getItemMonthlySummary({ year, month, itemType, page, limit });
            if (result.success) return res.status(200).json(result);
            return res.status(400).json(result);
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    }
};

export default StockController;
