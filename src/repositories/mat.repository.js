import { Material } from '../models/mat.model.js';
import { Op, fn, col, where as seqWhere } from 'sequelize';
import sequelize from '../config/db.js';
import { parseUserQty3, roundQty3 } from '../core/precision.js';

const MaterialRepo = {
    createMaterialEntry: async (materialData) => {
        try {
            console.log("[MaterialRepo] CREATE - Input data:", materialData);

            const allExisting = await Material.findAll({
                attributes: ['sku', 'variant_id'],
                paranoid: false,
            });

            const existingSkus = new Set();
            const existingVariants = new Set();
            let hasMatPrefix = false;
            let maxNum = 0;

            for (const row of allExisting) {
                const s = String(row.sku || '').trim();
                const v = String(row.variant_id || '').trim();
                if (s) existingSkus.add(s.toUpperCase());
                if (v) existingVariants.add(v.toUpperCase());
                const m = s.match(/^(MAT|MT)(\d+)$/i);
                if (m) {
                    if (m[1].toUpperCase() === 'MAT') hasMatPrefix = true;
                    const n = parseInt(m[2], 10);
                    if (!Number.isNaN(n) && n > maxNum) maxNum = n;
                }
            }

            const prefix = hasMatPrefix || existingSkus.size > 0 ? 'MAT' : 'MT';
            let nextNum = maxNum + 1;
            let newSku = `${prefix}${String(nextNum).padStart(4, '0')}`;
            while (existingSkus.has(newSku.toUpperCase()) || existingVariants.has(newSku.toUpperCase())) {
                nextNum += 1;
                newSku = `${prefix}${String(nextNum).padStart(4, '0')}`;
            }

            materialData.sku = newSku;
            materialData.variant_no = 0;
            materialData.variant_id = newSku;
            console.log("[MaterialRepo] CREATE - Generated new SKU:", newSku);

            const rawQty =
                materialData.quantity !== undefined && materialData.quantity !== null && String(materialData.quantity).trim() !== ''
                    ? materialData.quantity
                    : materialData.qty !== undefined && materialData.qty !== null && String(materialData.qty).trim() !== ''
                        ? materialData.qty
                        : materialData.weight !== undefined && materialData.weight !== null && String(materialData.weight).trim() !== ''
                            ? materialData.weight
                            : null;
            if (rawQty !== null) {
                materialData.quantity = parseUserQty3(rawQty, 'Quantity', { allowZero: true });
            } else {
                materialData.quantity = null;
            }
            delete materialData.qty;
            delete materialData.weight;

            if (materialData.mrp === undefined || materialData.mrp === null || String(materialData.mrp).trim() === '') {
                materialData.mrp = null;
            } else {
                const parsedMrp = Number(materialData.mrp);
                if (!Number.isFinite(parsedMrp) || parsedMrp < 0) {
                    throw new Error('MRP must be a non-negative number');
                }
                materialData.mrp = parsedMrp;
            }
            if (Object.prototype.hasOwnProperty.call(materialData, 'memo_unit')) {
                materialData.memo_unit = materialData.memo_unit == null || String(materialData.memo_unit).trim() === ''
                    ? null
                    : String(materialData.memo_unit).trim();
            }
            if (Object.prototype.hasOwnProperty.call(materialData, 'memo_capacity')) {
                materialData.memo_capacity = materialData.memo_capacity == null || String(materialData.memo_capacity).trim() === ''
                    ? null
                    : String(materialData.memo_capacity).trim();
            }

            const newMaterial = await Material.create(materialData);
            return { success: true, data: newMaterial, message: 'Material created successfully' };
        } catch (error) {
            console.error("[MaterialRepo] CREATE - Error:", error.message);
            return { success: false, message: error.message };
        }
    },

    getMaterials: async ({ page = 1, limit = 20, filters = {}, order = [['sku', 'ASC'], ['variant_no', 'ASC'], ['id', 'ASC']] } = {}) => {
        try {
            const offset = (page - 1) * limit;
            const where = { ...filters };
            const { rows: data, count: total } = await Material.findAndCountAll({
                where,
                order,
                limit,
                offset
            });
            return {
                success: true,
                data,
                meta: {
                    total,
                    page,
                    limit,
                    pages: Math.ceil(total / limit)
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    getMaterialById: async (id) => {
        try {
            const material = await Material.findByPk(id);
            if (!material) return { success: false, message: 'Material not found' };
            return { success: true, data: material };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Find a material by its code (SKU)
    getByCode: async (code) => {
        try {
            if (!code) return { success: false, message: 'code is required' };
            console.log('[MaterialRepo] GET BY CODE - Fetching material with code:', code);
            const material = await Material.findOne({ where: { sku: code }, order: [['variant_no', 'ASC'], ['id', 'ASC']] });
            if (!material) {
                console.log('[MaterialRepo] GET BY CODE - Material not found');
                return { success: false, message: 'Material not found' };
            }
            console.log('[MaterialRepo] GET BY CODE - Material found:', material.id);
            return { success: true, data: material };
        } catch (error) {
            console.error('[MaterialRepo] GET BY CODE - Error:', error.message);
            return { success: false, message: error.message };
        }
    },

    updateMaterial: async (id, updateData) => {
        try {
            const material = await Material.findByPk(id);
            if (!material) return { success: false, message: 'Material not found' };

            const {
                id: _id,
                sku: _sku,
                variant_no: _vno,
                variant_id: _vid,
                createdAt: _ca,
                updatedAt: _ua,
                deletedAt: _da,
                qty: rawQty,
                weight: rawWeight,
                ...safeData
            } = updateData || {};

            const incomingQty =
                safeData.quantity !== undefined && safeData.quantity !== null && String(safeData.quantity).trim() !== ''
                    ? safeData.quantity
                    : rawQty !== undefined && rawQty !== null && String(rawQty).trim() !== ''
                        ? rawQty
                        : rawWeight !== undefined && rawWeight !== null && String(rawWeight).trim() !== ''
                            ? rawWeight
                            : undefined;

            if (incomingQty !== undefined) {
                safeData.quantity = parseUserQty3(incomingQty, 'Quantity', { allowZero: true });
            } else if (Object.prototype.hasOwnProperty.call(safeData, 'quantity') && (safeData.quantity === null || String(safeData.quantity).trim() === '')) {
                safeData.quantity = null;
            }
            if (Object.prototype.hasOwnProperty.call(safeData, 'mrp')) {
                if (safeData.mrp === null || safeData.mrp === undefined || String(safeData.mrp).trim() === '') {
                    safeData.mrp = null;
                } else {
                    const parsedMrp = Number(safeData.mrp);
                    if (!Number.isFinite(parsedMrp) || parsedMrp < 0) throw new Error('MRP must be a non-negative number');
                    safeData.mrp = parsedMrp;
                }
            }
            if (Object.prototype.hasOwnProperty.call(safeData, 'memo_unit')) {
                safeData.memo_unit = safeData.memo_unit == null || String(safeData.memo_unit).trim() === '' ? null : String(safeData.memo_unit).trim();
            }
            if (Object.prototype.hasOwnProperty.call(safeData, 'memo_capacity')) {
                safeData.memo_capacity = safeData.memo_capacity == null || String(safeData.memo_capacity).trim() === '' ? null : String(safeData.memo_capacity).trim();
            }

            await material.update(safeData);
            return { success: true, data: material, message: 'Material updated successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    updateMaterialStatus: async (id, status) => {
        try {
            const material = await Material.findByPk(id);
            if (!material) return { success: false, message: 'Material not found' };
            await material.update({ status });
            return { success: true, data: material, message: 'Material status updated successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Soft-delete: sets status='DELETED' and lets paranoid handle deletedAt if needed
    deleteMaterial: async (id, deletedBy = null) => {
        try {
            const material = await Material.findByPk(id);
            if (!material) return { success: false, message: 'Material not found' };
            await material.update({ status: 'DELETED', deletedBy });
            await material.destroy(); // with paranoid:true it sets deletedAt
            return { success: true, message: 'Material soft-deleted successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Hard delete for admin
    hardDeleteMaterial: async (id) => {
        try {
            const material = await Material.findByPk(id, { paranoid: false });
            if (!material) return { success: false, message: 'Material not found' };
            await material.destroy({ force: true });
            return { success: true, message: 'Material permanently deleted' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    searchMaterials: async ({ searchTerm = '', page = 1, limit = 20, order = [['createdAt', 'DESC']] } = {}) => {
        try {
            const offset = (page - 1) * limit;
            const where = {
                [Op.or]: [
                    { sku: { [Op.iLike]: `%${searchTerm}%` } },
                    { variant_id: { [Op.iLike]: `%${searchTerm}%` } },
                    { name: { [Op.iLike]: `%${searchTerm}%` } },
                    { description: { [Op.iLike]: `%${searchTerm}%` } }
                ]
            };
            const { rows: data, count: total } = await Material.findAndCountAll({
                where,
                limit,
                offset,
                order
            });
            return {
                success: true,
                data,
                meta: {
                    total,
                    page,
                    limit,
                    pages: Math.ceil(total / limit)
                }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Return a lightweight material list with selected attributes for frontends
    getMaterialSummaries: async ({ page = 1, limit = 20, filters = {}, order = [['sku', 'ASC'], ['variant_no', 'ASC'], ['id', 'ASC']] } = {}) => {
        try {
            const offset = (page - 1) * limit;
            // build where clause; support name partial match alongside other filters
            const where = {};
            if (filters) {
                if (filters.status) where.status = filters.status;
                if (filters.name) where.name = { [Op.iLike]: `%${filters.name}%` };
                if (filters.sku) where.sku = filters.sku;
            }
            const attributes = ['id', 'sku', 'variant_no', 'variant_id', 'name', 'cost', 'mrp', 'quantity', 'unit', 'memo_unit', 'memo_capacity', 'tags', 'status'];
            const { rows: data, count: total } = await Material.findAndCountAll({ where, order, limit, offset, attributes });
            return {
                success: true,
                data,
                meta: { total, page, limit, pages: Math.ceil(total / limit) }
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Return distinct SKU groups (sku + name) for listing
    getMaterialSkuGroups: async ({ order = [['sku', 'ASC']] } = {}) => {
        try {
            const data = await Material.findAll({ attributes: ['sku', 'name'], group: ['sku', 'name'], order });
            return { success: true, data };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Return full material records for a given SKU (all variants in numeric variant_no order)
    getMaterialsBySku: async (sku) => {
        try {
            if (!sku) return { success: false, message: 'sku is required' };
            const data = await Material.findAll({ where: { sku }, order: [['variant_no', 'ASC'], ['id', 'ASC']] });
            return { success: true, data };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Find a material by its variant_id (string identifier)
    getMaterialByVariantId: async (variantId) => {
        try {
            if (!variantId) return { success: false, message: 'variantId is required' };
            console.log('[MaterialRepo] GET BY VARIANT - Fetching material with variant_id:', variantId);
            const material = await Material.findOne({ where: { variant_id: variantId } });
            if (!material) {
                console.log('[MaterialRepo] GET BY VARIANT - Material not found');
                return { success: false, message: 'Material not found' };
            }
            console.log('[MaterialRepo] GET BY VARIANT - Material found:', material.id);
            return { success: true, data: material };
        } catch (error) {
            console.error('[MaterialRepo] GET BY VARIANT - Error:', error.message);
            return { success: false, message: error.message };
        }
    },

    /**
     * Clone an existing material (identified by sourceVariantId) into a new material record
     * with a new variant_id and optional overridden fields (for example different cost/mrp).
     *
     * Params:
     *  - sourceVariantId: string (existing material variant_id to clone)
     *  - newVariantId: string (new unique variant_id for cloned material)
     *  - overrides: object (fields to override on the cloned record, e.g., { cost: '123', mrp: '150' })
     *  - createdBy: integer|null (optional user id)
     */
    cloneMaterialWithPrice: async ({ sourceVariantId, newVariantId, overrides = {}, createdBy = null } = {}) => {
        const t = await sequelize.transaction();
        try {
            console.log('[MaterialRepo] CLONE - source:', sourceVariantId, 'new:', newVariantId, 'overrides:', overrides);

            const source = await Material.findOne({ where: { variant_id: sourceVariantId }, transaction: t });
            if (!source) {
                await t.rollback();
                return { success: false, message: 'Source material not found' };
            }

            const baseSku = String(source.sku || '').trim();
            if (!baseSku || baseSku.includes('*')) {
                await t.rollback();
                return { success: false, message: 'Source material has an invalid base SKU' };
            }

            // Lock all active + soft-deleted variants under this base SKU to serialize numbering
            const siblings = await Material.findAll({
                where: seqWhere(fn('UPPER', col('sku')), baseSku.toUpperCase()),
                attributes: ['id', 'sku', 'variant_no', 'variant_id'],
                paranoid: false,
                order: [['variant_no', 'ASC'], ['id', 'ASC']],
                transaction: t,
                lock: t.LOCK.UPDATE,
            });

            const usedVariantNos = new Set();
            const usedVariantIds = new Set();
            let maxVariantNo = 0;
            const esc = baseSku.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
            const suffixRegex = new RegExp(`^${esc}\\*([1-9]\\d*)$`, 'i');

            for (const row of siblings) {
                const vid = String(row.variant_id || '').trim();
                if (vid) usedVariantIds.add(vid.toUpperCase());
                const vno = Number(row.variant_no);
                if (Number.isInteger(vno) && vno >= 0) {
                    usedVariantNos.add(vno);
                    if (vno > maxVariantNo) maxVariantNo = vno;
                }
                const m = vid.match(suffixRegex);
                if (m) {
                    const parsed = parseInt(m[1], 10);
                    if (Number.isInteger(parsed) && parsed > 0) {
                        usedVariantNos.add(parsed);
                        if (parsed > maxVariantNo) maxVariantNo = parsed;
                    }
                }
            }

            let targetVariantNo;
            let resolvedVariantId;

            if (newVariantId !== undefined && newVariantId !== null && String(newVariantId).trim() !== '') {
                const candidate = String(newVariantId).trim();
                const exactMatch = candidate.match(new RegExp(`^${esc}\\*([1-9]\\d*)$`));
                if (!exactMatch) {
                    await t.rollback();
                    return {
                        success: false,
                        message: `Invalid newVariantId "${candidate}": must match "${baseSku}*<positive integer>"`,
                    };
                }
                targetVariantNo = parseInt(exactMatch[1], 10);
                resolvedVariantId = `${baseSku}*${targetVariantNo}`;
                if (usedVariantNos.has(targetVariantNo) || usedVariantIds.has(resolvedVariantId.toUpperCase())) {
                    await t.rollback();
                    return {
                        success: false,
                        message: `Variant "${resolvedVariantId}" (variant_no=${targetVariantNo}) already exists for SKU ${baseSku}`,
                    };
                }
            } else {
                targetVariantNo = maxVariantNo + 1;
                while (
                    usedVariantNos.has(targetVariantNo) ||
                    usedVariantIds.has(`${baseSku}*${targetVariantNo}`.toUpperCase())
                ) {
                    targetVariantNo += 1;
                }
                resolvedVariantId = `${baseSku}*${targetVariantNo}`;
            }

            // copy source data, remove PK / timestamps
            const sourcePlain = source.get({ plain: true });
            const toCreate = { ...sourcePlain };
            delete toCreate.id;
            delete toCreate.createdAt;
            delete toCreate.updatedAt;
            delete toCreate.deletedAt;

            const {
                id: _id,
                sku: _sku,
                variant_no: _vno,
                variant_id: _vid,
                createdAt: _ca,
                updatedAt: _ua,
                deletedAt: _da,
                qty: overrideQty,
                weight: overrideWeight,
                ...safeOverrides
            } = overrides || {};

            Object.assign(toCreate, safeOverrides);
            toCreate.sku = baseSku;
            toCreate.variant_no = targetVariantNo;
            toCreate.variant_id = resolvedVariantId;

            if (safeOverrides.quantity !== undefined && safeOverrides.quantity !== null && String(safeOverrides.quantity).trim() !== '') {
                toCreate.quantity = parseUserQty3(safeOverrides.quantity, 'Quantity', { allowZero: true });
            } else if (overrideQty !== undefined && overrideQty !== null && String(overrideQty).trim() !== '') {
                toCreate.quantity = parseUserQty3(overrideQty, 'Quantity', { allowZero: true });
            } else if (overrideWeight !== undefined && overrideWeight !== null && String(overrideWeight).trim() !== '') {
                toCreate.quantity = parseUserQty3(overrideWeight, 'Quantity', { allowZero: true });
            } else {
                toCreate.quantity = roundQty3(sourcePlain.quantity ?? 0);
            }

            if (createdBy !== null) toCreate.createdBy = createdBy;

            const newMaterial = await Material.create(toCreate, { transaction: t });
            await t.commit();
            console.log('[MaterialRepo] CLONE - created new material id:', newMaterial.id, 'variant_no:', newMaterial.variant_no, 'variant_id:', newMaterial.variant_id);
            return { success: true, data: newMaterial, message: 'Material cloned successfully' };
        } catch (error) {
            await t.rollback();
            console.error('[MaterialRepo] CLONE - Error cloning material:', error.message);
            if (error?.name === 'SequelizeUniqueConstraintError') {
                return { success: false, message: 'Variant number already exists for this SKU' };
            }
            return { success: false, message: error.message };
        }
    }
};

export default MaterialRepo;