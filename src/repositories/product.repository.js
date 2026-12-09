import { Product } from '../models/product.model.js';
import { Op, fn, col, where as seqWhere } from 'sequelize';
import sequelize from '../config/db.js';
import { parseUserQty3, roundQty3 } from '../core/precision.js';

const ProductRepo = {
    createProductEntry: async (productData) => {
        try {
            console.log('[ProductRepo] CREATE - Input data:', productData);

            const allExisting = await Product.findAll({
                attributes: ['sku', 'variant_id'],
                paranoid: false,
            });

            const existingSkus = new Set();
            const existingVariants = new Set();
            let hasProdPrefix = false;
            let maxNum = 0;

            for (const row of allExisting) {
                const s = String(row.sku || '').trim();
                const v = String(row.variant_id || '').trim();
                if (s) existingSkus.add(s.toUpperCase());
                if (v) existingVariants.add(v.toUpperCase());
                const m = s.match(/^(PROD|PR)(\d+)$/i);
                if (m) {
                    if (m[1].toUpperCase() === 'PROD') hasProdPrefix = true;
                    const n = parseInt(m[2], 10);
                    if (!Number.isNaN(n) && n > maxNum) maxNum = n;
                }
            }

            const prefix = hasProdPrefix || existingSkus.size > 0 ? 'PROD' : 'PR';
            let nextNum = maxNum + 1;
            let newSku = `${prefix}${String(nextNum).padStart(4, '0')}`;
            while (existingSkus.has(newSku.toUpperCase()) || existingVariants.has(newSku.toUpperCase())) {
                nextNum += 1;
                newSku = `${prefix}${String(nextNum).padStart(4, '0')}`;
            }

            productData.sku = newSku;
            productData.variant_no = 0;
            productData.variant_id = newSku;
            console.log("[ProductRepo] CREATE - Generated new SKU:", newSku);

            // Map incoming frontend `quantity`, `qty`, or legacy `weight` to `quantity` (up to 3 dp)
            const rawQty =
                productData.quantity !== undefined && productData.quantity !== null && String(productData.quantity).trim() !== ''
                    ? productData.quantity
                    : productData.qty !== undefined && productData.qty !== null && String(productData.qty).trim() !== ''
                        ? productData.qty
                        : productData.weight !== undefined && productData.weight !== null && String(productData.weight).trim() !== ''
                            ? productData.weight
                            : null;
            if (rawQty !== null) {
                productData.quantity = parseUserQty3(rawQty, 'Quantity', { allowZero: true });
            }
            if (Object.prototype.hasOwnProperty.call(productData, 'memo_unit')) {
                productData.memo_unit = productData.memo_unit == null || String(productData.memo_unit).trim() === ''
                    ? null
                    : String(productData.memo_unit).trim();
            }
            if (Object.prototype.hasOwnProperty.call(productData, 'memo_capacity')) {
                productData.memo_capacity = productData.memo_capacity == null || String(productData.memo_capacity).trim() === ''
                    ? null
                    : String(productData.memo_capacity).trim();
            }
            
            const newProduct = await Product.create(productData);
            console.log('[ProductRepo] CREATE - Product created successfully:', newProduct.id);
            return { success: true, data: newProduct, message: 'Product created successfully' };
        } catch (error) {
            console.error('[ProductRepo] CREATE - Error creating product:', error.message);
            return { success: false, message: error.message };
        }
    },

    getProducts: async ({ page = 1, limit = 20, filters = {}, order = [['sku', 'ASC'], ['variant_no', 'ASC'], ['id', 'ASC']] } = {}) => {
        try {
            console.log('[ProductRepo] GET ALL - Query params:', { page, limit, filters });
            const offset = (page - 1) * limit;
            const where = { ...filters };
            const { rows: data, count: total } = await Product.findAndCountAll({
                where,
                order,
                limit,
                offset
            });
            console.log('[ProductRepo] GET ALL - Query result:', { recordCount: data.length, total, pages: Math.ceil(total / limit) });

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
            console.error('[ProductRepo] GET ALL - Query error:', error.message);
            return { success: false, message: error.message };
        }
    },

    // Return a lightweight product list with selected attributes for frontends
    getProductSummaries: async ({ page = 1, limit = 20, filters = {}, order = [['sku', 'ASC'], ['variant_no', 'ASC'], ['id', 'ASC']] } = {}) => {
        try {
            const offset = (page - 1) * limit;
            // build where clause; support name partial match alongside other filters
            const where = {};
            if (filters) {
                if (filters.status) where.status = filters.status;
                if (filters.name) where.name = { [Op.iLike]: `%${filters.name}%` };
                if (filters.sku) where.sku = filters.sku;
            }
            const attributes = ['id','sku','variant_no','variant_id','name','cost','mrp','quantity','unit','memo_unit','memo_capacity','tags','status'];
            const { rows: data, count: total } = await Product.findAndCountAll({ where, order, limit, offset, attributes });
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
    getSkuGroups: async ({ order = [['sku', 'ASC']] } = {}) => {
        try {
            const data = await Product.findAll({ attributes: ['sku', 'name'], group: ['sku', 'name'], order });
            return { success: true, data };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Return full product records for a given SKU (all variants in numeric variant_no order)
    getProductsBySku: async (sku) => {
        try {
            if (!sku) return { success: false, message: 'sku is required' };
            const data = await Product.findAll({ where: { sku }, order: [['variant_no', 'ASC'], ['id', 'ASC']] });
            return { success: true, data };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    getProductById: async (id) => {
        try {
            console.log('[ProductRepo] GET BY ID - Fetching product with id:', id);
            const product = await Product.findByPk(id);
            if (!product) {
                console.log('[ProductRepo] GET BY ID - Product not found');
                return { success: false, message: 'Product not found' };
            }
            console.log('[ProductRepo] GET BY ID - Product found:', product.id);
            return { success: true, data: product };
        } catch (error) {
            console.error('[ProductRepo] GET BY ID - Error:', error.message);
            return { success: false, message: error.message };
        }
    },

    // Find a product by its code (SKU)
    getByCode: async (code) => {
        try {
            if (!code) return { success: false, message: 'code is required' };
            console.log('[ProductRepo] GET BY CODE - Fetching product with code:', code);
            const product = await Product.findOne({ where: { sku: code }, order: [['variant_no', 'ASC'], ['id', 'ASC']] });
            if (!product) {
                console.log('[ProductRepo] GET BY CODE - Product not found');
                return { success: false, message: 'Product not found' };
            }
            console.log('[ProductRepo] GET BY CODE - Product found:', product.id);
            return { success: true, data: product };
        } catch (error) {
            console.error('[ProductRepo] GET BY CODE - Error:', error.message);
            return { success: false, message: error.message };
        }
    },

    // Find a product by its variant_id (string identifier)
    getProductByVariantId: async (variantId) => {
        try {
            if (!variantId) return { success: false, message: 'variantId is required' };
            console.log('[ProductRepo] GET BY VARIANT - Fetching product with variant_id:', variantId);
            const product = await Product.findOne({ where: { variant_id: variantId } });
            if (!product) {
                console.log('[ProductRepo] GET BY VARIANT - Product not found');
                return { success: false, message: 'Product not found' };
            }
            console.log('[ProductRepo] GET BY VARIANT - Product found:', product.id);
            return { success: true, data: product };
        } catch (error) {
            console.error('[ProductRepo] GET BY VARIANT - Error:', error.message);
            return { success: false, message: error.message };
        }
    },

    updateProduct: async (id, updateData) => {
        try {
            const product = await Product.findByPk(id);
            if (!product) return { success: false, message: 'Product not found' };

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
            }
            if (Object.prototype.hasOwnProperty.call(safeData, 'memo_unit')) {
                safeData.memo_unit = safeData.memo_unit == null || String(safeData.memo_unit).trim() === '' ? null : String(safeData.memo_unit).trim();
            }
            if (Object.prototype.hasOwnProperty.call(safeData, 'memo_capacity')) {
                safeData.memo_capacity = safeData.memo_capacity == null || String(safeData.memo_capacity).trim() === '' ? null : String(safeData.memo_capacity).trim();
            }

            await product.update(safeData);
            return { success: true, data: product, message: 'Product updated successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    updateProductStatus: async (id, status) => {
        try {
            const product = await Product.findByPk(id);
            if (!product) return { success: false, message: 'Product not found' };
            await product.update({ status });
            return { success: true, data: product, message: 'Product status updated successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Soft-delete: sets status='DELETED' and lets paranoid handle deletedAt if needed
    deleteProduct: async (id, deletedBy = null) => {
        try {
            const product = await Product.findByPk(id);
            if (!product) return { success: false, message: 'Product not found' };
            await product.update({ status: 'DELETED', deletedBy });
            await product.destroy(); // with paranoid:true it sets deletedAt
            return { success: true, message: 'Product soft-deleted successfully' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    // Hard delete for admin
    hardDeleteProduct: async (id) => {
        try {
            const product = await Product.findByPk(id, { paranoid: false });
            if (!product) return { success: false, message: 'Product not found' };
            await product.destroy({ force: true });
            return { success: true, message: 'Product permanently deleted' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    },

    searchProducts: async ({ searchTerm = '', page = 1, limit = 20, order = [['createdAt', 'DESC']] } = {}) => {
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
            const { rows: data, count: total } = await Product.findAndCountAll({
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
    }
,

    /**
     * Clone an existing product (identified by sourceVariantId) into a new product record
     * with a new variant_id and optional overridden fields (for example different cost/mrp).
     *
     * Params:
     *  - sourceVariantId: string (existing product variant_id to clone)
     *  - newVariantId: string (new unique variant_id for cloned product)
     *  - overrides: object (fields to override on the cloned record, e.g., { cost: '123', mrp: '150' })
     *  - createdBy: integer|null (optional user id)
     */
    cloneProductWithPrice: async ({ sourceVariantId, newVariantId, overrides = {}, createdBy = null } = {}) => {
        const t = await sequelize.transaction();
        try {
            console.log('[ProductRepo] CLONE - source:', sourceVariantId, 'new:', newVariantId, 'overrides:', overrides);

            const source = await Product.findOne({ where: { variant_id: sourceVariantId }, transaction: t });
            if (!source) {
                await t.rollback();
                return { success: false, message: 'Source product not found' };
            }

            const baseSku = String(source.sku || '').trim();
            if (!baseSku || baseSku.includes('*')) {
                await t.rollback();
                return { success: false, message: 'Source product has an invalid base SKU' };
            }

            // Lock all active + soft-deleted variants under this base SKU to serialize numbering
            const siblings = await Product.findAll({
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

            const newProduct = await Product.create(toCreate, { transaction: t });
            await t.commit();
            console.log('[ProductRepo] CLONE - created new product id:', newProduct.id, 'variant_no:', newProduct.variant_no, 'variant_id:', newProduct.variant_id);
            return { success: true, data: newProduct, message: 'Product cloned successfully' };
        } catch (error) {
            await t.rollback();
            console.error('[ProductRepo] CLONE - Error cloning product:', error.message);
            if (error?.name === 'SequelizeUniqueConstraintError') {
                return { success: false, message: 'Variant number already exists for this SKU' };
            }
            return { success: false, message: error.message };
        }
    }
};

export { ProductRepo };
