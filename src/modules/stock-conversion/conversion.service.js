import crypto from 'node:crypto';
import { Op, fn, col, where as seqWhere } from 'sequelize';
import config from '../../config/env.js';
import { ConversionTemplate } from '../../models/conversion-template.model.js';
import { ConversionRecord } from '../../models/conversion-record.model.js';
import IdempotencyService from '../../core/idempotency.service.js';
import { ROLES, normalizeRole } from '../../middlewares/auth.middleware.js';
import {
  roundQty,
  parseUserQty3,
  roundUnitCost,
  roundScaleFactor,
  roundMoney,
  addQty,
  subQty,
  mulQty,
  toScaled4BigInt,
  fromScaled4BigInt,
  formatScaled8BigInt,
} from '../../core/precision.js';

export const NEGATIVE_STOCK_ACK_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const WORKFLOW_VERSION = 2;
export const COSTING_MODEL_VERSION = 'FIFO_V2_SPLIT_LOT';

const VALUATION_BASIS_LABELS = Object.freeze({
  SINGLE_OUTPUT: 'Actual FIFO Cost — Single Output (100%)',
  EXPLICIT_SHARE: 'Actual FIFO Cost — Explicit Template Cost Share (%)',
  RELATIVE_MRP: 'Actual FIFO Cost — Relative Output Market Value (MRP)',
  RELATIVE_REFERENCE_COST: 'Actual FIFO Cost — Relative Catalog Reference Cost Proportion',
  SAME_UNIT_QTY: 'Actual FIFO Cost — Same-Unit Output Quantity Proportion',
});

export class ConversionDomainError extends Error {
  constructor(message, status = 400, code = 'CONVERSION_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        if (value[key] !== undefined) acc[key] = canonicalize(value[key]);
        return acc;
      }, {});
  }
  return value;
}

function sha256Hex(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(obj))).digest('hex');
}

function buildNegativeStockClaims({
  actorId,
  operation,
  targetType,
  targetId,
  requestedOutputQty,
  scaleFactor,
  scaledInputs,
  shortages,
}) {
  return {
    v: 1,
    actor_id: Number(actorId),
    operation: String(operation),
    target_type: String(targetType),
    target_id: Number(targetId),
    requested_output_qty: roundQty(requestedOutputQty),
    scale_factor: roundScaleFactor(scaleFactor),
    inputs: (scaledInputs || [])
      .slice()
      .sort((a, b) => `${a.item_type}:${a.fk_id}`.localeCompare(`${b.item_type}:${b.fk_id}`))
      .map((i) => ({
        item_type: String(i.item_type).toUpperCase(),
        fk_id: Number(i.fk_id),
        required_qty: roundQty(i.qty ?? i.required),
      })),
    shortages: (shortages || [])
      .slice()
      .sort((a, b) => `${a.item_type}:${a.fk_id}`.localeCompare(`${b.item_type}:${b.fk_id}`))
      .map((s) => ({
        item_type: String(s.item_type).toUpperCase(),
        fk_id: Number(s.fk_id),
        owned_qty: roundQty(s.owned),
        reserved_qty: roundQty(s.reserved ?? 0),
        available_qty: roundQty(s.available),
        required_qty: roundQty(s.required),
        shortage_qty: roundQty(s.shortage),
        projected_remaining_qty: roundQty(s.projected_remaining),
      })),
  };
}

export function createNegativeStockAckToken({
  actorId,
  operation,
  targetType,
  targetId,
  requestedOutputQty,
  scaleFactor,
  scaledInputs,
  shortages,
  nowMs = Date.now(),
  ttlMs = NEGATIVE_STOCK_ACK_TTL_MS,
}) {
  const claims = buildNegativeStockClaims({
    actorId,
    operation,
    targetType,
    targetId,
    requestedOutputQty,
    scaleFactor,
    scaledInputs,
    shortages,
  });
  const claimsHash = sha256Hex(claims);
  const exp = Math.floor(nowMs + ttlMs);
  const envelope = {
    v: 1,
    iat: Math.floor(nowMs),
    exp,
    ch: claimsHash,
  };
  const payloadB64 = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', config.auth.jwtSecret)
    .update(`neg-stock-ack-v1.${payloadB64}`)
    .digest('base64url');

  return {
    token: `nsa1.${payloadB64}.${sigB64}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifyNegativeStockAckToken({
  token,
  actorId,
  operation,
  targetType,
  targetId,
  requestedOutputQty,
  scaleFactor,
  scaledInputs,
  shortages,
  nowMs = Date.now(),
}) {
  if (!token || typeof token !== 'string' || !token.trim()) {
    return { valid: false, reason: 'MISSING_TOKEN' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'nsa1' || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const [, payloadB64, sigB64] = parts;
  const expectedSigBuf = crypto
    .createHmac('sha256', config.auth.jwtSecret)
    .update(`neg-stock-ack-v1.${payloadB64}`)
    .digest();

  let actualSigBuf;
  try {
    actualSigBuf = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false, reason: 'MALFORMED_SIGNATURE' };
  }

  if (
    actualSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(actualSigBuf, expectedSigBuf)
  ) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  let envelope;
  try {
    envelope = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'MALFORMED_PAYLOAD' };
  }

  if (
    !envelope ||
    envelope.v !== 1 ||
    !Number.isInteger(envelope.iat) ||
    !Number.isInteger(envelope.exp) ||
    typeof envelope.ch !== 'string' ||
    envelope.ch.length !== 64
  ) {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }

  if (envelope.iat > nowMs + 5000) {
    return { valid: false, reason: 'FUTURE_ISSUED_TOKEN' };
  }
  if (nowMs > envelope.exp) {
    return { valid: false, reason: 'EXPIRED_TOKEN' };
  }

  const expectedClaims = buildNegativeStockClaims({
    actorId,
    operation,
    targetType,
    targetId,
    requestedOutputQty,
    scaleFactor,
    scaledInputs,
    shortages,
  });
  const expectedClaimsHash = sha256Hex(expectedClaims);

  let tokenHashBuf;
  let expectedHashBuf;
  try {
    tokenHashBuf = Buffer.from(envelope.ch, 'hex');
    expectedHashBuf = Buffer.from(expectedClaimsHash, 'hex');
  } catch {
    return { valid: false, reason: 'MALFORMED_CLAIMS_DIGEST' };
  }

  if (
    tokenHashBuf.length !== expectedHashBuf.length ||
    !crypto.timingSafeEqual(tokenHashBuf, expectedHashBuf)
  ) {
    return { valid: false, reason: 'STALE_OR_MISMATCHED_CLAIMS' };
  }

  return { valid: true, reason: null };
}

/**
 * Pure read-time classification separating untouched historical records
 * from Stage 2 FIFO split-lot records. NEVER mutates or recalculates DB values.
 */
export function classifyConversionRecordCosting(plainRecord) {
  const meta = plainRecord?.production_metadata;
  const isNewWorkflow = Boolean(meta && Number(meta.workflow_version) === WORKFLOW_VERSION);

  if (!isNewWorkflow) {
    return {
      is_historical_record: true,
      costing_classification: 'HISTORICAL_RECORDED',
      costing_basis: 'HISTORICAL_AS_RECORDED',
      costing_basis_label: 'Historical Recorded Cost (Preserved As-Is)',
    };
  }

  const status = String(plainRecord?.status || '').toUpperCase();
  if (status === 'PENDING') {
    return {
      is_historical_record: false,
      costing_classification: 'PENDING_FIFO_EXECUTION',
      costing_basis: 'DETERMINED_AT_EXECUTION',
      costing_basis_label: 'Pending Execution (FIFO Cost Calculated Upon Approval)',
    };
  }

  if (status === 'REJECTED') {
    return {
      is_historical_record: false,
      costing_classification: 'REJECTED_NOT_EXECUTED',
      costing_basis: 'NONE',
      costing_basis_label: 'Rejected — No Inventory or Cost Impact',
    };
  }

  const basis = meta?.costing?.valuation_basis || 'SINGLE_OUTPUT';
  return {
    is_historical_record: false,
    costing_classification: 'NEW_FIFO_ALLOCATION',
    costing_basis: basis,
    costing_basis_label:
      VALUATION_BASIS_LABELS[basis] || `Actual FIFO Cost — ${basis}`,
  };
}

export function createConversionService({ sequelize, authUsersApi = null, catalogApi, inventoryCoreApi }) {
  if (!catalogApi || !inventoryCoreApi) {
    throw new Error('[StockConversion] catalogApi and inventoryCoreApi are required');
  }

  function resolveActor(actor, fallbackUserId = null) {
    const id = Number(actor?.id ?? fallbackUserId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ConversionDomainError('Authenticated user identity is required', 401, 'AUTH_REQUIRED');
    }
    const normalizedRole = normalizeRole(actor?.normalizedRole ?? actor?.role ?? 'user');
    const fullName = [actor?.first_name, actor?.last_name].filter(Boolean).join(' ').trim();
    return {
      id,
      email: actor?.email || null,
      name: fullName || actor?.email || `User #${id}`,
      role: normalizedRole,
      isAdminOrAbove: normalizedRole === ROLES.ADMIN || normalizedRole === ROLES.SUPER_ADMIN,
    };
  }

  function validateRequiredIdempotencyKey(rawKey) {
    const cleanKey = String(rawKey || '').trim();
    if (!cleanKey) {
      throw new ConversionDomainError(
        'Idempotency-Key header is required for conversion mutations',
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
    }
    if (cleanKey.length > 255) {
      throw new ConversionDomainError(
        'Idempotency-Key must not exceed 255 characters',
        400,
        'IDEMPOTENCY_KEY_TOO_LONG',
      );
    }
    return cleanKey;
  }

  /**
   * Three-layer idempotency wrapper:
   * 1. Pre-lock findReplay at transaction start
   * 2. Post-lock findReplay after acquiring domain row locks
   * 3. PostgreSQL 23505 unique constraint catch-and-replay on concurrent races
   */
  async function withIdempotencyProtection({ operation, idempotencyKey, canonicalPayload, run }) {
    const cleanKey = validateRequiredIdempotencyKey(idempotencyKey);

    try {
      return await sequelize.transaction(async (transaction) => {
        const preLockReplay = await IdempotencyService.findReplay({
          operation,
          idempotencyKey: cleanKey,
          payload: canonicalPayload,
          transaction,
        });
        if (preLockReplay?.response_snapshot) {
          return { ...preLockReplay.response_snapshot, replayed: true };
        }

        const checkReplayAfterLock = async () => {
          const postLockReplay = await IdempotencyService.findReplay({
            operation,
            idempotencyKey: cleanKey,
            payload: canonicalPayload,
            transaction,
          });
          return postLockReplay?.response_snapshot
            ? { ...postLockReplay.response_snapshot, replayed: true }
            : null;
        };

        const outcome = await run({ transaction, cleanKey, checkReplayAfterLock });
        if (outcome?.replayed) {
          return outcome;
        }

        await IdempotencyService.record({
          operation,
          idempotencyKey: cleanKey,
          payload: canonicalPayload,
          referenceType: outcome.referenceType || 'CONVERSION_RECORD',
          referenceId: outcome.referenceId,
          responseSnapshot: outcome.responsePayload,
          transaction,
        });

        return { ...outcome.responsePayload, replayed: false };
      });
    } catch (err) {
      if (err?.name === 'SequelizeUniqueConstraintError') {
        const constraintName = String(
          err?.parent?.constraint || err?.original?.constraint || '',
        );
        const isIdempotencyConstraint =
          constraintName === 'uq_idempotency_operation_key' ||
          constraintName === 'uq_conversion_records_submission_key' ||
          err?.fields?.idempotency_key !== undefined ||
          err?.fields?.submission_idempotency_key !== undefined;

        if (isIdempotencyConstraint) {
          const raceReplay = await IdempotencyService.findReplay({
            operation,
            idempotencyKey: cleanKey,
            payload: canonicalPayload,
          });
          if (raceReplay?.response_snapshot) {
            return { ...raceReplay.response_snapshot, replayed: true };
          }
        }
      }
      throw err;
    }
  }

  /**
   * Resolves valuation basis and weights across output lines without executing inventory writes.
   * Returns { basis, basisBigInts, totalBasisBigInt, weights }.
   */
  function resolveOutputValuationWeights(outputs, catalogByIdentity = new Map()) {
    if (!Array.isArray(outputs) || outputs.length === 0) {
      throw new ConversionDomainError('At least one output line is required', 400, 'EMPTY_LINES');
    }

    if (outputs.length === 1) {
      return {
        basis: 'SINGLE_OUTPUT',
        basisBigInts: [10000n],
        totalBasisBigInt: 10000n,
        weights: [1],
      };
    }

    // Tier 1 — EXPLICIT_SHARE (cost_share_percent defined on outputs summing to 100%)
    const anyExplicitShare = outputs.some(
      (o) => o.cost_share_percent !== undefined && o.cost_share_percent !== null && o.cost_share_percent !== '',
    );
    if (anyExplicitShare) {
      const shares = outputs.map((o, idx) => {
        if (o.cost_share_percent === undefined || o.cost_share_percent === null || o.cost_share_percent === '') {
          throw new ConversionDomainError(
            `Output line ${idx + 1} (${o.sku || 'output'}) is missing cost_share_percent when explicit cost shares are used`,
            400,
            'INVALID_COST_SHARE_SUM',
          );
        }
        const val = Number(o.cost_share_percent);
        if (!Number.isFinite(val) || val < 0 || val > 100) {
          throw new ConversionDomainError(
            `Output line ${idx + 1} (${o.sku || 'output'}) cost_share_percent must be between 0 and 100`,
            400,
            'INVALID_COST_SHARE_SUM',
          );
        }
        return roundQty(val);
      });
      const shareSum = shares.reduce((s, v) => s + v, 0);
      if (Math.abs(shareSum - 100) > 0.01) {
        throw new ConversionDomainError(
          `Explicit output cost_share_percent values must sum to 100% (got ${roundQty(shareSum)}%)`,
          400,
          'INVALID_COST_SHARE_SUM',
        );
      }
      const basisBigInts = shares.map((v) => toScaled4BigInt(v));
      const totalBasisBigInt = basisBigInts.reduce((s, b) => s + b, 0n);
      if (totalBasisBigInt <= 0n) {
        throw new ConversionDomainError('Explicit cost share sum must be positive', 400, 'INVALID_COST_SHARE_SUM');
      }
      return {
        basis: 'EXPLICIT_SHARE',
        basisBigInts,
        totalBasisBigInt,
        weights: basisBigInts.map((b) => Number(b) / Number(totalBasisBigInt)),
      };
    }

    // Lookup live catalog MRP and catalog reference cost (falling back to snapshot reference values)
    const mrps = outputs.map((o) => {
      const live = catalogByIdentity.get(`${o.item_type}:${Number(o.fk_id)}`);
      const liveMrp = live != null ? Number(live.mrp) : NaN;
      if (Number.isFinite(liveMrp) && liveMrp > 0) return roundMoney(liveMrp);
      const refMrp = Number(o.reference_mrp ?? o.mrp ?? 0);
      return Number.isFinite(refMrp) && refMrp > 0 ? roundMoney(refMrp) : 0;
    });

    // Tier 2 — RELATIVE_MRP (every output has positive MRP > 0)
    if (mrps.every((m) => m > 0)) {
      const basisBigInts = outputs.map((o, idx) => toScaled4BigInt(o.qty) * toScaled4BigInt(mrps[idx]));
      const totalBasisBigInt = basisBigInts.reduce((s, b) => s + b, 0n);
      if (totalBasisBigInt > 0n) {
        return {
          basis: 'RELATIVE_MRP',
          basisBigInts,
          totalBasisBigInt,
          weights: basisBigInts.map((b) => Number(b) / Number(totalBasisBigInt)),
        };
      }
    }

    // Tier 3 — RELATIVE_REFERENCE_COST (every output has positive catalog reference cost > 0)
    // Strictly used as dimensionless weight proportion; NEVER replaces FIFO totalInputCost!
    const refCosts = outputs.map((o) => {
      const live = catalogByIdentity.get(`${o.item_type}:${Number(o.fk_id)}`);
      const liveCost = live != null ? Number(live.cost) : NaN;
      if (Number.isFinite(liveCost) && liveCost > 0) return roundUnitCost(liveCost);
      const snapCost = Number(o.reference_cost ?? o.cost ?? 0);
      return Number.isFinite(snapCost) && snapCost > 0 ? roundUnitCost(snapCost) : 0;
    });

    if (refCosts.every((c) => c > 0)) {
      const basisBigInts = outputs.map((o, idx) => toScaled4BigInt(o.qty) * toScaled4BigInt(refCosts[idx]));
      const totalBasisBigInt = basisBigInts.reduce((s, b) => s + b, 0n);
      if (totalBasisBigInt > 0n) {
        return {
          basis: 'RELATIVE_REFERENCE_COST',
          basisBigInts,
          totalBasisBigInt,
          weights: basisBigInts.map((b) => Number(b) / Number(totalBasisBigInt)),
        };
      }
    }

    // Tier 4 — SAME_UNIT_QTY (only when all normalized output units match)
    const distinctUnits = new Set(
      outputs.map((o) => String(o.unit || '').trim().toLowerCase()).filter(Boolean),
    );
    if (distinctUnits.size === 1) {
      const basisBigInts = outputs.map((o) => toScaled4BigInt(o.qty));
      const totalBasisBigInt = basisBigInts.reduce((s, b) => s + b, 0n);
      if (totalBasisBigInt > 0n) {
        return {
          basis: 'SAME_UNIT_QTY',
          basisBigInts,
          totalBasisBigInt,
          weights: basisBigInts.map((b) => Number(b) / Number(totalBasisBigInt)),
        };
      }
    }

    // Hard block: Mixed units with zero valuation basis
    throw new ConversionDomainError(
      'Multi-output conversion with mixed output units requires explicit cost shares, positive output MRPs, or positive output catalog reference costs',
      400,
      'MULTI_OUTPUT_VALUATION_REQUIRED',
      {
        units: [...distinctUnits],
        outputs: outputs.map((o) => ({ sku: o.sku, variant_id: o.variant_id, unit: o.unit })),
      },
    );
  }

  /**
   * Allocates exact 8-dp FIFO input cost (`exactTotalCostScaled8`) across outputs
   * using pure BigInt Euclidean split-lot valuation so persisted `stock_records`
   * IN movements reconcile with persisted OUT movements to 0.00000000 drift.
   */
  function allocateOutputCostsWithSplitLots(scaledOutputs, exactTotalCostScaled8, catalogByIdentity) {
    const mIn = BigInt(exactTotalCostScaled8);
    const { basis, basisBigInts, totalBasisBigInt, weights } = resolveOutputValuationWeights(
      scaledOutputs,
      catalogByIdentity,
    );

    // Find highest-weight output index to absorb the last 10^-8 rounding unit
    let maxIdx = 0;
    for (let i = 1; i < basisBigInts.length; i += 1) {
      if (basisBigInts[i] > basisBigInts[maxIdx]) {
        maxIdx = i;
      }
    }

    const allocatedM = new Array(scaledOutputs.length).fill(0n);
    let assignedOther = 0n;
    for (let i = 0; i < scaledOutputs.length; i += 1) {
      if (i === maxIdx) continue;
      // Round-half-up in BigInt: (mIn * basis_i + totalBasis / 2) / totalBasis
      const shareM = (mIn * basisBigInts[i] + totalBasisBigInt / 2n) / totalBasisBigInt;
      allocatedM[i] = shareM;
      assignedOther += shareM;
    }
    allocatedM[maxIdx] = mIn - assignedOther;

    const outputsWithTranches = [];
    const allocationAudit = [];
    let verifyOutM = 0n;

    for (let i = 0; i < scaledOutputs.length; i += 1) {
      const line = scaledOutputs[i];
      const qScaled4 = toScaled4BigInt(line.qty);
      if (qScaled4 <= 0n) {
        throw new ConversionDomainError(
          `Scaled output quantity for ${line.sku} is too small`,
          400,
          'SCALED_QUANTITY_TOO_SMALL',
        );
      }

      const mLine = allocatedM[i];
      const uFloor4 = mLine / qScaled4;
      const rem = mLine % qScaled4;

      const tranches = [];
      if (rem === 0n) {
        const qtyNum = fromScaled4BigInt(qScaled4);
        const costNum = fromScaled4BigInt(uFloor4);
        tranches.push({
          slot: 'T1',
          qty: qtyNum,
          cost: costNum,
          exact_value_8dp: formatScaled8BigInt(qScaled4 * uFloor4),
        });
      } else {
        const qFloor4 = qScaled4 - rem;
        const qCeil4 = rem;
        const uCeil4 = uFloor4 + 1n;

        // Place smaller-quantity tranche first (T1) and larger-quantity tranche second (T2)
        // so stock_current_values.last_cost reflects the nearest-rounded unit cost.
        const orderedPairs =
          qFloor4 <= qCeil4
            ? [
                { q4: qFloor4, u4: uFloor4 },
                { q4: qCeil4, u4: uCeil4 },
              ]
            : [
                { q4: qCeil4, u4: uCeil4 },
                { q4: qFloor4, u4: uFloor4 },
              ];

        orderedPairs.forEach((pair, tIdx) => {
          tranches.push({
            slot: `T${tIdx + 1}`,
            qty: fromScaled4BigInt(pair.q4),
            cost: fromScaled4BigInt(pair.u4),
            exact_value_8dp: formatScaled8BigInt(pair.q4 * pair.u4),
          });
        });
      }

      let linePersistedM = 0n;
      let linePersistedQ4 = 0n;
      for (const tr of tranches) {
        const tq4 = toScaled4BigInt(tr.qty);
        const tu4 = toScaled4BigInt(tr.cost);
        linePersistedQ4 += tq4;
        linePersistedM += tq4 * tu4;
      }

      if (linePersistedQ4 !== qScaled4 || linePersistedM !== mLine) {
        throw new ConversionDomainError(
          `Split-lot reconciliation invariant failed for ${line.sku}`,
          500,
          'SPLIT_LOT_RECONCILIATION_ERROR',
        );
      }
      verifyOutM += linePersistedM;

      // Nearest 4-dp display unit cost for record summary (equals T2.cost when 2 tranches)
      const nearestUnitCost = tranches[tranches.length - 1].cost;
      const allocatedCost4dp = roundUnitCost(Number(mLine) / 1e8);

      outputsWithTranches.push({
        ...line,
        cost: nearestUnitCost,
        allocated_cost: allocatedCost4dp,
        exact_allocated_cost_8dp: formatScaled8BigInt(mLine),
        allocation_weight: Number(weights[i].toFixed(6)),
        tranches,
      });

      allocationAudit.push({
        item_type: line.item_type,
        fk_id: line.fk_id,
        sku: line.sku,
        variant_id: line.variant_id,
        qty: line.qty,
        unit: line.unit,
        weight: Number(weights[i].toFixed(6)),
        allocated_cost_4dp: allocatedCost4dp,
        exact_allocated_cost_8dp: formatScaled8BigInt(mLine),
        display_unit_cost: nearestUnitCost,
        tranche_count: tranches.length,
        tranches,
      });
    }

    if (verifyOutM !== mIn) {
      throw new ConversionDomainError(
        'Total persisted output tranche value did not reconcile with total FIFO input cost',
        500,
        'LEDGER_RECONCILIATION_ERROR',
      );
    }

    return {
      valuationBasis: basis,
      outputsWithTranches,
      allocationAudit,
    };
  }

  async function normalizeAndValidateLines(
    rawLines,
    defaultType,
    { rejectDuplicates = false, isOutput = false, transaction } = {},
  ) {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw new ConversionDomainError('At least one line item is required', 400, 'EMPTY_LINES');
    }

    const prepared = rawLines.map((line, idx) => {
      let qty;
      try {
        qty = parseUserQty3(
          line?.qty ?? line?.quantity,
          `Line ${idx + 1} (${line?.sku || 'item'}) quantity`,
          { allowZero: false },
        );
      } catch (err) {
        throw new ConversionDomainError(err.message, err.status || 400, err.code || 'INVALID_QUANTITY');
      }
      const wastagePercent = !isOutput && line?.wastage_percent != null ? Number(line.wastage_percent) : 0;
      if (!Number.isFinite(wastagePercent) || wastagePercent < 0 || wastagePercent >= 100) {
        throw new ConversionDomainError(
          `Line ${idx + 1} wastage_percent must be between 0 and 99.99`,
          400,
          'INVALID_WASTAGE_PERCENT',
        );
      }

      const hasExplicitShare =
        isOutput &&
        line?.cost_share_percent !== undefined &&
        line?.cost_share_percent !== null &&
        line?.cost_share_percent !== '';
      let costSharePercent = null;
      if (hasExplicitShare) {
        costSharePercent = Number(line.cost_share_percent);
        if (!Number.isFinite(costSharePercent) || costSharePercent < 0 || costSharePercent > 100) {
          throw new ConversionDomainError(
            `Line ${idx + 1} cost_share_percent must be between 0 and 100`,
            400,
            'INVALID_COST_SHARE_SUM',
          );
        }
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
        ...(hasExplicitShare ? { cost_share_percent: roundQty(costSharePercent) } : {}),
      };
    });

    const resolved = await catalogApi.resolveMovementReferences(prepared, transaction).catch((err) => {
      throw new ConversionDomainError(err.message, err.status || 400, err.code || 'ITEM_REFERENCE_INVALID');
    });

    const seenIdentities = new Set();
    const catalogByIdentity = new Map();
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
      catalogByIdentity.set(identityKey, itemRecord);

      finalLines.push({
        sku: itemRecord.sku,
        variant_id: itemRecord.variant_id || line.variant_id || null,
        fk_id: itemRecord.id,
        item_type: line.item_type,
        item_name: line.item_name || itemRecord.name,
        qty: line.qty,
        unit: line.unit || itemRecord.unit || 'pcs',
        variant_no: itemRecord.variant_no ?? null,
        memo_unit: itemRecord.memo_unit ?? null,
        ...(line.wastage_percent ? { wastage_percent: line.wastage_percent } : {}),
        ...(line.cost_share_percent != null ? { cost_share_percent: line.cost_share_percent } : {}),
        reference_cost: roundUnitCost(itemRecord.cost || 0),
        reference_mrp: itemRecord.mrp != null ? roundMoney(itemRecord.mrp) : null,
      });
    }

    return { finalLines, catalogByIdentity };
  }

  function assertNoInputOutputSelfLoop(inputs, outputs) {
    const inputSet = new Set(inputs.map((i) => `${i.item_type}:${Number(i.fk_id)}`));
    for (const out of outputs) {
      if (inputSet.has(`${out.item_type}:${Number(out.fk_id)}`)) {
        throw new ConversionDomainError(
          `Item ${out.variant_id || out.sku} cannot appear as both an input and an output in the same conversion template`,
          400,
          'INVALID_SELF_CONVERSION',
        );
      }
    }
  }

  /**
   * Primary output (`outputs[0]`) is the authoritative scaling anchor, avoiding
   * physical unit summation errors across mixed-unit co-products while remaining
   * 100% identical for single-output templates.
   */
  function computePrimaryBaseOutput(templateData) {
    const outputs = templateData?.outputs || [];
    const primary = outputs[0];
    const baseQty = roundQty(primary?.qty || 0);
    if (!primary || baseQty <= 0) {
      throw new ConversionDomainError('Template is missing a valid primary output quantity', 400, 'INVALID_TEMPLATE_DATA');
    }
    return {
      primaryOutput: primary,
      baseOutputQty: baseQty,
      baseOutputUnit: primary.unit || 'pcs',
    };
  }

  function extractSingleConversionPlanRequest(payload = {}, { isAdminOrAbove = false } = {}) {
    const hasLegacyOverride = payload.inputs !== undefined || payload.outputs !== undefined;
    const hasAdminOverrideFields =
      payload.override_inputs !== undefined ||
      payload.override_outputs !== undefined ||
      payload.expected_wastage_percent !== undefined ||
      payload.override_action !== undefined;

    if (!isAdminOrAbove && (hasLegacyOverride || hasAdminOverrideFields)) {
      throw new ConversionDomainError(
        'Only ADMIN or SUPER_ADMIN may override conversion template ratios or lines',
        403,
        'TEMPLATE_OVERRIDE_FORBIDDEN',
      );
    }

    if (Array.isArray(payload.production_plan)) {
      if (payload.production_plan.length === 0) {
        throw new ConversionDomainError('production_plan cannot be empty', 400, 'PLAN_REQUIRED');
      }
      if (payload.production_plan.length > 1) {
        throw new ConversionDomainError(
          'Submit one conversion template per request so each execution maintains an isolated approval and costing audit record',
          400,
          'SINGLE_TEMPLATE_REQUIRED',
        );
      }
      const single = payload.production_plan[0] || {};
      if (!isAdminOrAbove && (single.inputs !== undefined || single.outputs !== undefined || single.override_inputs !== undefined || single.override_outputs !== undefined)) {
        throw new ConversionDomainError(
          'Only ADMIN or SUPER_ADMIN may override conversion template ratios or lines',
          403,
          'TEMPLATE_OVERRIDE_FORBIDDEN',
        );
      }
      const tplId = Number(single.template_id);
      if (!Number.isInteger(tplId) || tplId <= 0) {
        throw new ConversionDomainError('template_id is required', 400, 'TEMPLATE_ID_REQUIRED');
      }
      return {
        template_id: tplId,
        target_output_qty: single.target_output_qty ?? single.actual_conversion_qty ?? null,
        multiplier: single.multiplier ?? single.quantity ?? null,
        override_inputs: single.override_inputs ?? single.inputs ?? null,
        override_outputs: single.override_outputs ?? single.outputs ?? null,
        expected_wastage_percent: single.expected_wastage_percent ?? payload.expected_wastage_percent ?? null,
        override_action: single.override_action ?? payload.override_action ?? null,
        expected_template_version: single.expected_template_version ?? payload.expected_template_version ?? null,
      };
    }

    const tplId = Number(payload.template_id);
    if (!Number.isInteger(tplId) || tplId <= 0) {
      throw new ConversionDomainError('template_id is required', 400, 'TEMPLATE_ID_REQUIRED');
    }
    return {
      template_id: tplId,
      target_output_qty: payload.target_output_qty ?? payload.actual_conversion_qty ?? null,
      multiplier: payload.multiplier ?? payload.quantity ?? null,
      override_inputs: payload.override_inputs ?? payload.inputs ?? null,
      override_outputs: payload.override_outputs ?? payload.outputs ?? null,
      expected_wastage_percent: payload.expected_wastage_percent ?? null,
      override_action: payload.override_action ?? null,
      expected_template_version: payload.expected_template_version ?? null,
    };
  }

  function computeStrictScaledLines(template, { target_output_qty = null, multiplier = null }) {
    const { primaryOutput, baseOutputQty, baseOutputUnit } = computePrimaryBaseOutput(template.template_data);

    let scaleFactor;
    let requestedOutputQty;

    if (target_output_qty !== null && target_output_qty !== undefined && String(target_output_qty).trim() !== '') {
      let targetNum;
      try {
        targetNum = parseUserQty3(target_output_qty, 'Conversion quantity', { allowZero: false });
      } catch (err) {
        throw new ConversionDomainError(
          err.message,
          err.status || 400,
          err.code === 'INVALID_QUANTITY_PRECISION' ? 'INVALID_QUANTITY_PRECISION' : 'INVALID_PRODUCTION_QUANTITY',
        );
      }
      requestedOutputQty = roundQty(targetNum);
      scaleFactor = roundScaleFactor(requestedOutputQty / baseOutputQty);
    } else {
      const multNum = Number(multiplier ?? 1);
      if (!Number.isFinite(multNum) || multNum <= 0) {
        throw new ConversionDomainError(
          'Conversion quantity / multiplier must be greater than zero',
          400,
          'INVALID_PRODUCTION_QUANTITY',
        );
      }
      scaleFactor = roundScaleFactor(multNum);
      requestedOutputQty = roundQty(baseOutputQty * scaleFactor);
    }

    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
      throw new ConversionDomainError(
        'Computed scale factor must be greater than zero',
        400,
        'SCALED_QUANTITY_TOO_SMALL',
      );
    }

    const templateWastagePct = Number(template.template_data?.expected_wastage_percent || 0);
    const scaledInputs = [];

    for (const input of template.template_data.inputs || []) {
      const baseScaled = mulQty(input.qty, scaleFactor);
      const lineWastagePct = Number(input.wastage_percent ?? templateWastagePct ?? 0);
      const wastageQty = lineWastagePct > 0 ? mulQty(baseScaled, lineWastagePct / 100) : 0;
      const totalRequired = addQty(baseScaled, wastageQty);

      if (totalRequired <= 0) {
        throw new ConversionDomainError(
          `Scaled input quantity for ${input.variant_id || input.sku} rounds to zero; enter a larger conversion quantity`,
          400,
          'SCALED_QUANTITY_TOO_SMALL',
        );
      }

      scaledInputs.push({
        sku: input.sku,
        variant_id: input.variant_id || null,
        fk_id: Number(input.fk_id),
        item_type: String(input.item_type || 'MATERIAL').toUpperCase(),
        item_name: input.item_name,
        unit: input.unit || 'pcs',
        ...(input.variant_no !== undefined ? { variant_no: input.variant_no } : {}),
        ...(input.memo_unit !== undefined ? { memo_unit: input.memo_unit } : {}),
        template_qty: roundQty(input.qty),
        base_qty: baseScaled,
        wastage_percent: lineWastagePct,
        wastage_qty: wastageQty,
        qty: totalRequired,
        reference_cost: roundUnitCost(input.reference_cost ?? input.cost ?? 0),
        reference_mrp: roundMoney(input.reference_mrp ?? input.mrp ?? 0),
      });
    }

    const scaledOutputs = [];
    for (let idx = 0; idx < (template.template_data.outputs || []).length; idx += 1) {
      const output = template.template_data.outputs[idx];
      // Guarantee primary output equals requestedOutputQty exactly when target_output_qty was specified
      const producedQty =
        idx === 0 && target_output_qty != null && String(target_output_qty).trim() !== ''
          ? requestedOutputQty
          : mulQty(output.qty, scaleFactor);

      if (producedQty <= 0) {
        throw new ConversionDomainError(
          `Scaled output quantity for ${output.variant_id || output.sku} rounds to zero; enter a larger conversion quantity`,
          400,
          'SCALED_QUANTITY_TOO_SMALL',
        );
      }

      scaledOutputs.push({
        sku: output.sku,
        variant_id: output.variant_id || null,
        fk_id: Number(output.fk_id),
        item_type: String(output.item_type || 'PRODUCT').toUpperCase(),
        item_name: output.item_name,
        unit: output.unit || 'pcs',
        ...(output.variant_no !== undefined ? { variant_no: output.variant_no } : {}),
        ...(output.memo_unit !== undefined ? { memo_unit: output.memo_unit } : {}),
        template_qty: roundQty(output.qty),
        qty: producedQty,
        ...(output.cost_share_percent != null ? { cost_share_percent: roundQty(output.cost_share_percent) } : {}),
        reference_cost: roundUnitCost(output.reference_cost ?? output.cost ?? 0),
        reference_mrp: roundMoney(output.reference_mrp ?? output.mrp ?? 0),
      });
    }

    return {
      primaryOutput,
      baseOutputQty,
      baseOutputUnit,
      requestedOutputQty,
      scaleFactor,
      scaledInputs,
      scaledOutputs,
    };
  }

  function enrichScaledLinesWithCatalogMetadata(lines = [], catalogByIdentity) {
    for (const line of lines) {
      const key = `${String(line.item_type || '').toUpperCase()}:${Number(line.fk_id)}`;
      const itemRecord = catalogByIdentity?.get(key);
      if (!itemRecord) continue;
      if (line.variant_no === undefined) {
        line.variant_no = itemRecord.variant_no ?? null;
      }
      if (line.memo_unit === undefined) {
        line.memo_unit = itemRecord.memo_unit ?? null;
      }
    }
    return lines;
  }

  function buildImmutableTemplateSnapshot(template, scaledPlan) {
    return {
      snapshot_version: WORKFLOW_VERSION,
      template_id: Number(template.id),
      template_name: template.template_name,
      template_description: template.description || null,
      template_updated_at: template.updatedAt ? new Date(template.updatedAt).toISOString() : null,
      base_output_qty: scaledPlan.baseOutputQty,
      base_output_unit: scaledPlan.baseOutputUnit,
      primary_output: {
        item_type: scaledPlan.primaryOutput.item_type,
        fk_id: Number(scaledPlan.primaryOutput.fk_id),
        sku: scaledPlan.primaryOutput.sku,
        variant_id: scaledPlan.primaryOutput.variant_id || null,
        item_name: scaledPlan.primaryOutput.item_name,
        qty: roundQty(scaledPlan.primaryOutput.qty),
        unit: scaledPlan.baseOutputUnit,
      },
      requested_output_qty: scaledPlan.requestedOutputQty,
      scale_factor: scaledPlan.scaleFactor,
      expected_wastage_percent: Number(template.template_data?.expected_wastage_percent || 0),
      template_inputs: (template.template_data.inputs || []).map((i) => ({ ...i })),
      template_outputs: (template.template_data.outputs || []).map((o) => ({ ...o })),
      scaled_inputs: scaledPlan.scaledInputs.map((i) => ({ ...i })),
      scaled_outputs: scaledPlan.scaledOutputs.map((o) => ({ ...o })),
    };
  }

  function computeLiveShortagesFromBalances(scaledInputs, balancesMap) {
    const lineStatuses = [];
    const shortages = [];

    for (const input of scaledInputs) {
      const key = `${input.item_type}:${Number(input.fk_id)}`;
      const bal = balancesMap.get(key) || { owned: 0, reserved: 0, available: 0 };
      const owned = roundQty(bal.owned);
      const reserved = roundQty(bal.reserved || 0);
      const available = roundQty(bal.available);
      const required = roundQty(input.qty);
      const projectedRemaining = subQty(available, required);
      const sufficient = available >= required;
      const shortage = sufficient ? 0 : subQty(required, available);

      const entry = {
        sku: input.sku,
        variant_id: input.variant_id || null,
        fk_id: Number(input.fk_id),
        item_type: input.item_type,
        item_name: input.item_name,
        unit: input.unit || 'pcs',
        owned,
        reserved,
        available,
        required,
        projected_remaining: projectedRemaining,
        shortage,
        sufficient,
      };
      lineStatuses.push(entry);
      if (!sufficient) {
        shortages.push(entry);
      }
    }

    return { lineStatuses, shortages };
  }

  function assertLiveNegativeStockAcknowledged({
    token,
    actorId,
    operation,
    targetType,
    targetId,
    requestedOutputQty,
    scaleFactor,
    scaledInputs,
    liveShortages,
    nowMs = Date.now(),
  }) {
    if (!liveShortages || liveShortages.length === 0) {
      return null;
    }

    const verification = verifyNegativeStockAckToken({
      token,
      actorId,
      operation,
      targetType,
      targetId,
      requestedOutputQty,
      scaleFactor,
      scaledInputs,
      shortages: liveShortages,
      nowMs,
    });

    if (!verification.valid) {
      const fresh = createNegativeStockAckToken({
        actorId,
        operation,
        targetType,
        targetId,
        requestedOutputQty,
        scaleFactor,
        scaledInputs,
        shortages: liveShortages,
        nowMs,
      });

      throw new ConversionDomainError(
        'Live input stock is insufficient and requires explicit negative-stock confirmation',
        409,
        'NEGATIVE_STOCK_CONFIRMATION_REQUIRED',
        {
          reason: verification.reason,
          mode: operation,
          target_type: targetType,
          target_id: Number(targetId),
          requested_output_qty: roundQty(requestedOutputQty),
          scale_factor: roundScaleFactor(scaleFactor),
          shortages: liveShortages,
          negative_stock_ack_token: fresh.token,
          negative_stock_ack_expires_at: fresh.expiresAt,
        },
      );
    }

    return {
      acknowledged_by: Number(actorId),
      acknowledged_at: new Date(nowMs).toISOString(),
      operation,
      shortages: liveShortages,
    };
  }

  async function loadActiveCatalogMap(lines, transaction) {
    const matIds = [
      ...new Set(lines.filter((l) => l.item_type === 'MATERIAL').map((l) => Number(l.fk_id))),
    ];
    const prodIds = [
      ...new Set(lines.filter((l) => l.item_type === 'PRODUCT').map((l) => Number(l.fk_id))),
    ];
    const [mats, prods] = await Promise.all([
      matIds.length ? catalogApi.getMaterialsByIds(matIds, { transaction }) : [],
      prodIds.length ? catalogApi.getProductsByIds(prodIds, { transaction }) : [],
    ]);
    const map = new Map();
    for (const m of mats) {
      if (m.status === 'ACTIVE') map.set(`MATERIAL:${Number(m.id)}`, m);
    }
    for (const p of prods) {
      if (p.status === 'ACTIVE') map.set(`PRODUCT:${Number(p.id)}`, p);
    }
    for (const line of lines) {
      const key = `${line.item_type}:${Number(line.fk_id)}`;
      if (!map.has(key)) {
        throw new ConversionDomainError(
          `${line.item_type} #${line.fk_id} (${line.variant_id || line.sku}) does not exist or is inactive`,
          409,
          'ITEM_INACTIVE_OR_MISSING',
        );
      }
    }
    return map;
  }

  function generateConversionRef(now = new Date()) {
    const yyyymmdd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `CONV-${yyyymmdd}-${rand}`;
  }

  /**
   * Shared locked executor used by BOTH:
   * - ADMIN / SUPER_ADMIN immediate execution (`EXECUTE_IMMEDIATE`)
   * - ADMIN / SUPER_ADMIN approval of a USER's PENDING submission (`APPROVE_PENDING`)
   *
   * Never invoked on historical `COMPLETED` or `REJECTED` records.
   */
  async function executeLockedConversionRecord({
    record,
    actorInfo,
    operation,
    ackTargetType,
    ackTargetId,
    negativeStockAckToken = null,
    isAutoApproved = false,
    approvalRemarks = null,
    checkReplayAfterLock = null,
    nowMs = Date.now(),
    transaction,
  }) {
    if (record.status !== 'PENDING') {
      throw new ConversionDomainError(
        `Conversion ${record.conversion_ref} is already ${record.status} and cannot be executed`,
        409,
        'CONVERSION_NOT_PENDING',
      );
    }

    const snapshot = record.template_snapshot || {};
    const scaledInputs = Array.isArray(snapshot.scaled_inputs) && snapshot.scaled_inputs.length > 0
      ? snapshot.scaled_inputs
      : record.inputs;
    const scaledOutputs = Array.isArray(snapshot.scaled_outputs) && snapshot.scaled_outputs.length > 0
      ? snapshot.scaled_outputs
      : record.outputs;
    const requestedOutputQty = roundQty(
      record.requested_output_qty ?? snapshot.requested_output_qty ?? scaledOutputs[0]?.qty ?? 0,
    );
    const scaleFactor = roundScaleFactor(record.scale_factor ?? snapshot.scale_factor ?? 1);

    // 1. Deterministic global catalog row locks (MATERIAL id ASC, then PRODUCT id ASC)
    const allMovements = [
      ...scaledInputs.map((i) => ({ ...i, movement_type: 'OUT' })),
      ...scaledOutputs.map((o) => ({ ...o, movement_type: 'IN' })),
    ];
    const liveBalancesMap = await inventoryCoreApi
      .lockAndValidateMovements(allMovements, transaction)
      .catch((err) => {
        throw new ConversionDomainError(
          err.message,
          err.status || 409,
          err.code || 'ITEM_INACTIVE_OR_MISSING',
        );
      });

    if (typeof checkReplayAfterLock === 'function') {
      const replay = await checkReplayAfterLock();
      if (replay) return { replayedResult: replay };
    }

    // 2. Live negative-stock shortage verification under row lock
    const { shortages: liveShortages } = computeLiveShortagesFromBalances(scaledInputs, liveBalancesMap);
    const executionShortageAck = assertLiveNegativeStockAcknowledged({
      token: negativeStockAckToken,
      actorId: actorInfo.id,
      operation,
      targetType: ackTargetType,
      targetId: ackTargetId,
      requestedOutputQty,
      scaleFactor,
      scaledInputs,
      liveShortages,
      nowMs,
    });

    // 3. Load locked catalog items for valuation weights (RELATIVE_MRP / RELATIVE_REFERENCE_COST)
    const catalogByIdentity = await loadActiveCatalogMap(scaledOutputs, transaction);
    // Validate valuation basis BEFORE writing any stock rows
    resolveOutputValuationWeights(scaledOutputs, catalogByIdentity);

    // 4. Consume inputs via FIFO (never makes individual IN batches negative; records deficits as UNMATCHED)
    const {
      outMovements,
      totalCost: totalInputCost4dp,
      exactTotalCostScaled8,
      matchedCostScaled8,
      unmatchedCostScaled8,
      matchedQty,
      unmatchedQty,
    } = await inventoryCoreApi.consumeFIFO(scaledInputs, {
      transaction,
      batchNumber: record.conversion_ref,
      source: 'PRODUCTION',
      conversionRecordId: record.id,
      buildDescription: () => `Consumed in conversion: ${record.conversion_ref}`,
      createdBy: actorInfo.id,
    });

    // 5. Partition exact 8-dp FIFO input cost across output tranches
    const { valuationBasis, outputsWithTranches, allocationAudit } =
      allocateOutputCostsWithSplitLots(scaledOutputs, exactTotalCostScaled8, catalogByIdentity);

    // 6. Produce finished outputs (1 or 2 split-lot IN tranches per output line)
    const { inMovements, exactProducedValueScaled8 } = await inventoryCoreApi.produceStock(
      outputsWithTranches,
      {
        transaction,
        batchNumber: record.conversion_ref,
        source: 'PRODUCTION',
        conversionRecordId: record.id,
        buildDescription: () => `Produced in conversion: ${record.conversion_ref}`,
        createdBy: actorInfo.id,
      },
    );

    if (exactProducedValueScaled8 !== exactTotalCostScaled8) {
      throw new ConversionDomainError(
        'Persisted output inventory value failed exact FIFO input cost reconciliation',
        500,
        'LEDGER_RECONCILIATION_ERROR',
      );
    }

    // 7. Refresh stock_current_values cache inside the same transaction
    await inventoryCoreApi.refreshCurrentValues([...outMovements, ...inMovements], { transaction });

    const nowIso = new Date(nowMs).toISOString();
    const actorSummary = {
      id: actorInfo.id,
      email: actorInfo.email,
      name: actorInfo.name,
      role: actorInfo.role,
    };

    const existingHistory = Array.isArray(record.status_history) ? [...record.status_history] : [];
    if (isAutoApproved) {
      existingHistory.push({
        status: 'COMPLETED',
        action: 'AUTO_APPROVED',
        at: nowIso,
        actor: actorSummary,
        ...(approvalRemarks ? { remarks: approvalRemarks } : {}),
      });
    } else {
      existingHistory.push({
        status: 'COMPLETED',
        action: 'APPROVED',
        at: nowIso,
        actor: actorSummary,
        ...(approvalRemarks ? { remarks: approvalRemarks } : {}),
      });
    }
    existingHistory.push({
      status: 'COMPLETED',
      action: 'EXECUTED',
      at: nowIso,
      actor: actorSummary,
      movements_created: outMovements.length + inMovements.length,
      total_input_cost: totalInputCost4dp,
      exact_fifo_cost_8dp: formatScaled8BigInt(exactTotalCostScaled8),
      valuation_basis: valuationBasis,
      ...(executionShortageAck ? { shortage_acknowledged: true } : {}),
    });

    const prevMeta = record.production_metadata && typeof record.production_metadata === 'object'
      ? record.production_metadata
      : {};

    const updatedMeta = {
      ...prevMeta,
      workflow_version: WORKFLOW_VERSION,
      costing_mode: 'NEW_FIFO_ALLOCATION',
      scale_factor: scaleFactor,
      requested_output_qty: requestedOutputQty,
      matched_fifo_qty: matchedQty,
      unmatched_fifo_qty: unmatchedQty,
      ...(executionShortageAck ? { execution_shortage_ack: executionShortageAck } : {}),
      costing: {
        model_version: COSTING_MODEL_VERSION,
        valuation_basis: valuationBasis,
        total_fifo_input_cost_4dp: totalInputCost4dp,
        exact_fifo_input_cost_8dp: formatScaled8BigInt(exactTotalCostScaled8),
        exact_persisted_output_value_8dp: formatScaled8BigInt(exactProducedValueScaled8),
        exact_matched_fifo_cost_8dp: formatScaled8BigInt(matchedCostScaled8),
        exact_unmatched_deficit_cost_8dp: formatScaled8BigInt(unmatchedCostScaled8),
        reconciliation_drift_8dp: '0.00000000',
        allocations: allocationAudit,
      },
    };

    await record.update(
      {
        inputs: scaledInputs,
        outputs: outputsWithTranches,
        total_input_cost: totalInputCost4dp,
        status: 'COMPLETED',
        approved_by: actorInfo.id,
        approved_at: new Date(nowMs),
        approval_remarks: approvalRemarks || null,
        executed_by: actorInfo.id,
        executed_at: new Date(nowMs),
        updated_by: actorInfo.id,
        production_metadata: updatedMeta,
        status_history: existingHistory,
      },
      { transaction },
    );

    return {
      outMovements,
      inMovements,
      totalInputCost4dp,
      exactTotalCostScaled8,
      matchedQty,
      unmatchedQty,
      valuationBasis,
    };
  }

  async function hydrateConversionRecords(records, { includeMovements = false, transaction } = {}) {
    const list = Array.isArray(records) ? records : [records];
    const plainList = list.map((r) => (typeof r?.toJSON === 'function' ? r.toJSON() : { ...r }));

    const userIds = [];
    for (const r of plainList) {
      if (r.created_by) userIds.push(r.created_by);
      if (r.approved_by) userIds.push(r.approved_by);
      if (r.rejected_by) userIds.push(r.rejected_by);
      if (r.executed_by) userIds.push(r.executed_by);
    }

    const userMap =
      authUsersApi?.getUsersSummaryByIds && userIds.length > 0
        ? await authUsersApi.getUsersSummaryByIds(userIds, { transaction })
        : new Map();

    const enriched = [];
    for (const plain of plainList) {
      const classification = classifyConversionRecordCosting(plain);
      const item = {
        ...plain,
        ...classification,
        submitted_by_user: plain.created_by ? userMap.get(Number(plain.created_by)) || null : null,
        approved_by_user: plain.approved_by ? userMap.get(Number(plain.approved_by)) || null : null,
        rejected_by_user: plain.rejected_by ? userMap.get(Number(plain.rejected_by)) || null : null,
        executed_by_user: plain.executed_by ? userMap.get(Number(plain.executed_by)) || null : null,
      };

      if (includeMovements && plain.status === 'COMPLETED' && inventoryCoreApi.getMovementsByConversionRecordId) {
        item.stock_movements = await inventoryCoreApi.getMovementsByConversionRecordId(plain.id, {
          transaction,
        });
      }

      enriched.push(item);
    }

    return Array.isArray(records) ? enriched : enriched[0];
  }

  return {
    createNegativeStockAckToken,
    verifyNegativeStockAckToken,
    classifyConversionRecordCosting,

    // =========================================================================
    // SIDE A — CONVERSION TEMPLATES
    // =========================================================================
    async listTemplates({ page = 1, limit = 50, status = 'ACTIVE', search = '', actor = null } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
      const offset = (safePage - 1) * safeLimit;
      const where = {};

      const role = actor ? normalizeRole(actor.normalizedRole ?? actor.role) : ROLES.ADMIN;
      const normalizedStatus = String(status || 'ACTIVE').trim().toUpperCase();

      if (role === ROLES.USER) {
        where.status = 'ACTIVE';
      } else if (normalizedStatus && normalizedStatus !== 'ALL') {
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

    async getTemplateById(id, { actor = null } = {}) {
      const template = await ConversionTemplate.findByPk(id);
      const role = actor ? normalizeRole(actor.normalizedRole ?? actor.role) : ROLES.ADMIN;
      if (!template || (role === ROLES.USER && template.status !== 'ACTIVE')) {
        throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
      }
      return { success: true, data: template };
    },

    async createTemplate({
      template_name,
      description,
      inputs,
      outputs,
      expected_wastage_percent = 0,
      created_by = null,
    }) {
      const cleanName = String(template_name || '').trim();
      if (!cleanName) {
        throw new ConversionDomainError('template_name is required', 400, 'TEMPLATE_NAME_REQUIRED');
      }
      const wastagePct = Number(expected_wastage_percent || 0);
      if (!Number.isFinite(wastagePct) || wastagePct < 0 || wastagePct >= 100) {
        throw new ConversionDomainError(
          'expected_wastage_percent must be between 0 and 99.99',
          400,
          'INVALID_WASTAGE_PERCENT',
        );
      }

      try {
        return await sequelize.transaction(async (transaction) => {
          const existingName = await ConversionTemplate.findOne({
            where: seqWhere(fn('LOWER', col('template_name')), cleanName.toLowerCase()),
            transaction,
          });
          if (existingName) {
            throw new ConversionDomainError(
              `An active template named "${cleanName}" already exists`,
              409,
              'TEMPLATE_NAME_EXISTS',
            );
          }

          const { finalLines: normalizedInputs } = await normalizeAndValidateLines(inputs, 'MATERIAL', {
            rejectDuplicates: true,
            isOutput: false,
            transaction,
          });
          const { finalLines: normalizedOutputs, catalogByIdentity } = await normalizeAndValidateLines(
            outputs,
            'PRODUCT',
            {
              rejectDuplicates: true,
              isOutput: true,
              transaction,
            },
          );

          assertNoInputOutputSelfLoop(normalizedInputs, normalizedOutputs);
          resolveOutputValuationWeights(normalizedOutputs, catalogByIdentity);

          const template = await ConversionTemplate.create(
            {
              template_name: cleanName,
              description: description ? String(description).trim() : null,
              template_data: {
                inputs: normalizedInputs,
                outputs: normalizedOutputs,
                ...(wastagePct > 0 ? { expected_wastage_percent: roundQty(wastagePct) } : {}),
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
      } catch (err) {
        if (err?.name === 'SequelizeUniqueConstraintError') {
          throw new ConversionDomainError(
            `An active template named "${cleanName}" already exists`,
            409,
            'TEMPLATE_NAME_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateTemplate(id, updates = {}, userId = null) {
      try {
        return await sequelize.transaction(async (transaction) => {
          const template = await ConversionTemplate.findByPk(id, {
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!template) {
            throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
          }

          if (
            updates.expected_template_version !== undefined &&
            updates.expected_template_version !== null &&
            Number(updates.expected_template_version) !== Number(template.version || 1)
          ) {
            throw new ConversionDomainError(
              `Template "${template.template_name}" was modified by another admin (expected v${updates.expected_template_version}, current v${template.version || 1}). Reload before saving.`,
              409,
              'TEMPLATE_VERSION_CONFLICT',
              { expected_version: Number(updates.expected_template_version), current_version: Number(template.version || 1) },
            );
          }

          const patch = {
            updated_by: userId,
            version: Number(template.version || 1) + 1,
          };

          if (updates.template_name !== undefined) {
            const cleanName = String(updates.template_name || '').trim();
            if (!cleanName) {
              throw new ConversionDomainError('template_name cannot be empty', 400, 'TEMPLATE_NAME_REQUIRED');
            }
            if (cleanName.toLowerCase() !== String(template.template_name || '').toLowerCase()) {
              const dup = await ConversionTemplate.findOne({
                where: {
                  [Op.and]: [
                    seqWhere(fn('LOWER', col('template_name')), cleanName.toLowerCase()),
                    { id: { [Op.ne]: template.id } },
                  ],
                },
                transaction,
              });
              if (dup) {
                throw new ConversionDomainError(
                  `An active template named "${cleanName}" already exists`,
                  409,
                  'TEMPLATE_NAME_EXISTS',
                );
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

          if (
            updates.inputs !== undefined ||
            updates.outputs !== undefined ||
            updates.expected_wastage_percent !== undefined
          ) {
            const rawInputs = updates.inputs !== undefined ? updates.inputs : template.template_data.inputs;
            const rawOutputs = updates.outputs !== undefined ? updates.outputs : template.template_data.outputs;
            const wastagePct =
              updates.expected_wastage_percent !== undefined
                ? Number(updates.expected_wastage_percent || 0)
                : Number(template.template_data.expected_wastage_percent || 0);

            if (!Number.isFinite(wastagePct) || wastagePct < 0 || wastagePct >= 100) {
              throw new ConversionDomainError(
                'expected_wastage_percent must be between 0 and 99.99',
                400,
                'INVALID_WASTAGE_PERCENT',
              );
            }

            const { finalLines: nextInputs } = await normalizeAndValidateLines(rawInputs, 'MATERIAL', {
              rejectDuplicates: true,
              isOutput: false,
              transaction,
            });
            const { finalLines: nextOutputs, catalogByIdentity } = await normalizeAndValidateLines(
              rawOutputs,
              'PRODUCT',
              {
                rejectDuplicates: true,
                isOutput: true,
                transaction,
              },
            );

            assertNoInputOutputSelfLoop(nextInputs, nextOutputs);
            resolveOutputValuationWeights(nextOutputs, catalogByIdentity);

            const nextData = {
              ...template.template_data,
              inputs: nextInputs,
              outputs: nextOutputs,
            };
            if (wastagePct > 0) {
              nextData.expected_wastage_percent = roundQty(wastagePct);
            } else {
              delete nextData.expected_wastage_percent;
            }
            patch.template_data = nextData;
          }

          // Updating ConversionTemplate NEVER touches historical or pending ConversionRecord rows
          await template.update(patch, { transaction });
          return {
            success: true,
            data: template,
            message: 'Template updated successfully',
          };
        });
      } catch (err) {
        if (err?.name === 'SequelizeUniqueConstraintError') {
          throw new ConversionDomainError(
            `An active template named "${updates.template_name}" already exists`,
            409,
            'TEMPLATE_NAME_EXISTS',
          );
        }
        throw err;
      }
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
    // SIDE B — STOCK CHECK, PREVIEW & ROLE-BRANCHED SUBMISSION / EXECUTION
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

    async previewProduction(payload = {}, { actor = null, nowMs = Date.now() } = {}) {
      const actorInfo = actor ? resolveActor(actor) : { id: null, role: ROLES.ADMIN, isAdminOrAbove: true };
      const planReq = extractSingleConversionPlanRequest(payload, { isAdminOrAbove: actorInfo.isAdminOrAbove });
      const template = await ConversionTemplate.findByPk(planReq.template_id);
      if (!template) {
        throw new ConversionDomainError(`Template ${planReq.template_id} not found`, 404, 'TEMPLATE_NOT_FOUND');
      }

      if (actorInfo.role === ROLES.USER && template.status !== 'ACTIVE') {
        throw new ConversionDomainError('Template not found', 404, 'TEMPLATE_NOT_FOUND');
      }

      const scaledPlan = computeStrictScaledLines(template, planReq);
      if (actorInfo.isAdminOrAbove && (planReq.override_inputs || planReq.override_outputs)) {
        if (planReq.override_inputs) {
          scaledPlan.scaledInputs = (await normalizeAndValidateLines(planReq.override_inputs, 'input', { rejectDuplicates: true })).finalLines;
        }
        if (planReq.override_outputs) {
          scaledPlan.scaledOutputs = (await normalizeAndValidateLines(planReq.override_outputs, 'output', { rejectDuplicates: true })).finalLines;
        }
        assertNoInputOutputSelfLoop(scaledPlan.scaledInputs, scaledPlan.scaledOutputs);
      }
      const catalogByIdentity = await loadActiveCatalogMap(
        [...scaledPlan.scaledInputs, ...scaledPlan.scaledOutputs],
      );
      enrichScaledLinesWithCatalogMetadata(scaledPlan.scaledInputs, catalogByIdentity);
      enrichScaledLinesWithCatalogMetadata(scaledPlan.scaledOutputs, catalogByIdentity);
      const valuationPreview = resolveOutputValuationWeights(
        scaledPlan.scaledOutputs,
        catalogByIdentity,
      );

      const materialAvailability = [];
      const shortages = [];
      let estimatedFifoTotalCost = 0;

      for (const mat of scaledPlan.scaledInputs) {
        const stock = await inventoryCoreApi.getSkuOrVariantAvailability({
          sku: mat.sku,
          itemType: mat.item_type,
          fkId: mat.fk_id,
          variantId: mat.variant_id,
        });
        const owned = roundQty(stock.owned_qty || 0);
        const reserved = roundQty(stock.reserved_qty || 0);
        const available = roundQty(stock.available_qty || 0);
        const shortage = available < mat.qty ? subQty(mat.qty, available) : 0;
        const sufficient = available >= mat.qty;
        const projectedRemaining = subQty(available, mat.qty);

        // Reference-only FIFO cost simulation from open batches (never authoritative for execution)
        let remEst = mat.qty;
        let lineEstCost = 0;
        for (const b of stock.batches || []) {
          if (remEst <= 0) break;
          const take = Math.min(Number(b.qty || 0), remEst);
          if (take > 0) {
            lineEstCost += take * Number(b.cost || 0);
            remEst = subQty(remEst, take);
          }
        }
        const catItem = catalogByIdentity.get(`${mat.item_type}:${mat.fk_id}`);
        const refCatalogCost = roundUnitCost(catItem?.cost ?? mat.reference_cost ?? 0);
        if (remEst > 0) {
          const latestBatchCost =
            stock.batches && stock.batches.length > 0
              ? roundUnitCost(stock.batches[stock.batches.length - 1].cost)
              : refCatalogCost;
          lineEstCost += remEst * latestBatchCost;
        }
        estimatedFifoTotalCost += lineEstCost;

        const entry = {
          sku: mat.sku,
          item_type: mat.item_type,
          item_name: mat.item_name,
          unit: mat.unit || stock.unit || 'pcs',
          fk_id: mat.fk_id,
          variant_id: mat.variant_id,
          template_qty: mat.template_qty,
          base_required: mat.base_qty,
          wastage_percent: mat.wastage_percent,
          wastage_qty: mat.wastage_qty,
          required: mat.qty,
          owned,
          reserved,
          available,
          projected_remaining: projectedRemaining,
          shortage,
          sufficient,
          feasible: true,
          reference_only: true,
          reference_weighted_avg_unit_cost: stock.reference_weighted_avg_unit_cost ?? null,
          reference_catalog_cost: refCatalogCost,
          estimated_fifo_line_cost: roundUnitCost(lineEstCost),
        };
        materialAvailability.push(entry);
        if (!sufficient) {
          shortages.push(entry);
        }
      }

      const outputDetails = [];
      for (let idx = 0; idx < scaledPlan.scaledOutputs.length; idx += 1) {
        const out = scaledPlan.scaledOutputs[idx];
        const stock = await inventoryCoreApi.getSkuOrVariantAvailability({
          sku: out.sku,
          itemType: out.item_type,
          fkId: out.fk_id,
          variantId: out.variant_id,
        });
        const available = roundQty(stock.available_qty || 0);
        outputDetails.push({
          ...out,
          allocation_weight: Number(valuationPreview.weights[idx].toFixed(6)),
          current_available: available,
          projected_available: addQty(available, out.qty),
        });
      }

      const hasShortage = shortages.length > 0;
      let ackTokenInfo = null;
      if (hasShortage && actor?.id) {
        const actorInfo = resolveActor(actor);
        const previewOperation = actorInfo.isAdminOrAbove ? 'EXECUTE_IMMEDIATE' : 'SUBMIT_PENDING';
        ackTokenInfo = createNegativeStockAckToken({
          actorId: actorInfo.id,
          operation: previewOperation,
          targetType: 'TEMPLATE',
          targetId: template.id,
          requestedOutputQty: scaledPlan.requestedOutputQty,
          scaleFactor: scaledPlan.scaleFactor,
          scaledInputs: scaledPlan.scaledInputs,
          shortages,
          nowMs,
        });
      }

      return {
        success: true,
        data: {
          materials: materialAvailability,
          products: outputDetails,
          templates: [
            {
              template_id: template.id,
              template_name: template.template_name,
              status: template.status,
              primary_output: {
                sku: scaledPlan.primaryOutput.sku,
                variant_id: scaledPlan.primaryOutput.variant_id || null,
                item_name: scaledPlan.primaryOutput.item_name,
                unit: scaledPlan.baseOutputUnit,
              },
              base_output_qty: scaledPlan.baseOutputQty,
              base_output_unit: scaledPlan.baseOutputUnit,
              scale_factor: scaledPlan.scaleFactor,
              target_output_qty: scaledPlan.requestedOutputQty,
              quantity: scaledPlan.scaleFactor,
            },
          ],
          valuation_preview: {
            reference_only: true,
            valuation_basis: valuationPreview.basis,
            valuation_basis_label: VALUATION_BASIS_LABELS[valuationPreview.basis] || valuationPreview.basis,
            estimated_fifo_input_cost: roundUnitCost(estimatedFifoTotalCost),
          },
          has_shortage: hasShortage,
          shortages,
          negative_stock_ack_token: ackTokenInfo ? ackTokenInfo.token : null,
          negative_stock_ack_expires_at: ackTokenInfo ? ackTokenInfo.expiresAt : null,
          can_execute: template.status === 'ACTIVE',
          feasible: true,
          summary: {
            total_materials: materialAvailability.length,
            total_products: outputDetails.length,
            total_templates: 1,
            shortage_materials_count: shortages.length,
          },
        },
      };
    },

    /**
     * Role-branched conversion submission:
     * - USER -> creates PENDING ConversionRecord (zero stock movements)
     * - ADMIN / SUPER_ADMIN -> creates & executes COMPLETED ConversionRecord atomically
     */
    async submitConversion(
      payload = {},
      { idempotencyKey = null, actor = null, userId = null, nowMs = Date.now() } = {},
    ) {
      const actorInfo = resolveActor(actor, userId);
      const cleanKey = validateRequiredIdempotencyKey(idempotencyKey || payload.idempotency_key);

      // Build canonical idempotency payload BEFORE rejecting overrides so key-reuse with overrides is caught
      const canonicalPayload = {
        actor_id: actorInfo.id,
        actor_role: actorInfo.role,
        template_id: payload.template_id ?? payload.production_plan?.[0]?.template_id ?? null,
        target_output_qty:
          payload.target_output_qty ??
          payload.actual_conversion_qty ??
          payload.production_plan?.[0]?.target_output_qty ??
          null,
        multiplier:
          payload.multiplier ??
          payload.quantity ??
          payload.production_plan?.[0]?.multiplier ??
          payload.production_plan?.[0]?.quantity ??
          null,
        notes: payload.notes ? String(payload.notes).trim() : null,
        approval_remarks: payload.approval_remarks ? String(payload.approval_remarks).trim() : null,
        has_manual_line_overrides: Boolean(
          payload.inputs !== undefined ||
          payload.outputs !== undefined ||
          payload.override_inputs !== undefined ||
          payload.override_outputs !== undefined
        ),
        override_action: payload.override_action ?? null,
        expected_template_version: payload.expected_template_version ?? null,
        override_inputs: payload.override_inputs ?? payload.inputs ?? null,
        override_outputs: payload.override_outputs ?? payload.outputs ?? null,
        plan_count: Array.isArray(payload.production_plan) ? payload.production_plan.length : 1,
      };

      return withIdempotencyProtection({
        operation: 'SUBMIT_CONVERSION',
        idempotencyKey: cleanKey,
        canonicalPayload,
        run: async ({ transaction, checkReplayAfterLock }) => {
          const planReq = extractSingleConversionPlanRequest(payload, { isAdminOrAbove: actorInfo.isAdminOrAbove });
          const hasInlineOverride = Boolean(planReq.override_inputs || planReq.override_outputs || planReq.expected_wastage_percent !== null);
          const template = await ConversionTemplate.findByPk(planReq.template_id, {
            transaction,
            lock: hasInlineOverride ? transaction.LOCK.UPDATE : undefined,
          });
          if (!template) {
            throw new ConversionDomainError(`Template ${planReq.template_id} not found`, 404, 'TEMPLATE_NOT_FOUND');
          }
          if (template.status !== 'ACTIVE') {
            throw new ConversionDomainError(
              `Template "${template.template_name}" is ${template.status} and cannot be submitted`,
              409,
              'TEMPLATE_INACTIVE',
            );
          }
          if (
            planReq.expected_template_version !== null &&
            Number(planReq.expected_template_version) !== Number(template.version || 1)
          ) {
            throw new ConversionDomainError(
              `Template "${template.template_name}" was modified by another admin (expected v${planReq.expected_template_version}, current v${template.version || 1}).`,
              409,
              'TEMPLATE_VERSION_CONFLICT',
              { expected_version: Number(planReq.expected_template_version), current_version: Number(template.version || 1) },
            );
          }

          const scaledPlan = computeStrictScaledLines(template, planReq);
          let appliedTemplateVersion = Number(template.version || 1);
          if (actorInfo.isAdminOrAbove && hasInlineOverride) {
            if (!['THIS_CONVERSION_ONLY', 'UPDATE_SAVED_TEMPLATE'].includes(String(planReq.override_action || ''))) {
              throw new ConversionDomainError(
                'You changed the conversion settings. Choose THIS_CONVERSION_ONLY or UPDATE_SAVED_TEMPLATE.',
                400,
                'TEMPLATE_OVERRIDE_CONFIRMATION_REQUIRED',
              );
            }
            if (planReq.override_inputs) {
              scaledPlan.scaledInputs = (await normalizeAndValidateLines(planReq.override_inputs, 'input', { rejectDuplicates: true, transaction })).finalLines;
            }
            if (planReq.override_outputs) {
              scaledPlan.scaledOutputs = (await normalizeAndValidateLines(planReq.override_outputs, 'output', { rejectDuplicates: true, transaction })).finalLines;
            }
            assertNoInputOutputSelfLoop(scaledPlan.scaledInputs, scaledPlan.scaledOutputs);

            if (planReq.override_action === 'UPDATE_SAVED_TEMPLATE') {
              const nextVersion = appliedTemplateVersion + 1;
              await template.update(
                {
                  template_data: {
                    inputs: scaledPlan.scaledInputs,
                    outputs: scaledPlan.scaledOutputs,
                    ...(planReq.expected_wastage_percent !== null
                      ? { expected_wastage_percent: Number(planReq.expected_wastage_percent || 0) }
                      : {}),
                  },
                  version: nextVersion,
                  updated_by: actorInfo.id,
                },
                { transaction },
              );
              appliedTemplateVersion = nextVersion;
            }
          }
          const catalogByIdentity = await loadActiveCatalogMap(
            [...scaledPlan.scaledInputs, ...scaledPlan.scaledOutputs],
            transaction,
          );
          enrichScaledLinesWithCatalogMetadata(scaledPlan.scaledInputs, catalogByIdentity);
          enrichScaledLinesWithCatalogMetadata(scaledPlan.scaledOutputs, catalogByIdentity);
          resolveOutputValuationWeights(scaledPlan.scaledOutputs, catalogByIdentity);

          const templateSnapshot = buildImmutableTemplateSnapshot(template, scaledPlan);
          const conversionRef = generateConversionRef(new Date(nowMs));
          const nowDate = new Date(nowMs);
          const nowIso = nowDate.toISOString();
          const cleanNotes = payload.notes ? String(payload.notes).trim() : null;
          const ackToken = payload.negative_stock_ack_token || null;

          const actorSummary = {
            id: actorInfo.id,
            email: actorInfo.email,
            name: actorInfo.name,
            role: actorInfo.role,
          };

          // Branch A: Regular USER -> PENDING record ONLY (zero stock writes)
          if (!actorInfo.isAdminOrAbove) {
            const liveBalancesMap = await inventoryCoreApi.getBalances(
              scaledPlan.scaledInputs,
              transaction,
            );
            const { shortages: liveShortages } = computeLiveShortagesFromBalances(
              scaledPlan.scaledInputs,
              liveBalancesMap,
            );
            const submissionShortageAck = assertLiveNegativeStockAcknowledged({
              token: ackToken,
              actorId: actorInfo.id,
              operation: 'SUBMIT_PENDING',
              targetType: 'TEMPLATE',
              targetId: template.id,
              requestedOutputQty: scaledPlan.requestedOutputQty,
              scaleFactor: scaledPlan.scaleFactor,
              scaledInputs: scaledPlan.scaledInputs,
              liveShortages,
              nowMs,
            });

            const pendingRecord = await ConversionRecord.create(
              {
                conversion_ref: conversionRef,
                template_id: template.id,
                template_name: template.template_name,
                template_version: appliedTemplateVersion,
                inputs: scaledPlan.scaledInputs,
                outputs: scaledPlan.scaledOutputs.map((o) => ({ ...o, cost: null })),
                total_input_cost: null,
                notes: cleanNotes,
                template_snapshot: templateSnapshot,
                requested_output_qty: scaledPlan.requestedOutputQty,
                scale_factor: scaledPlan.scaleFactor,
                submission_idempotency_key: cleanKey,
                submitted_at: nowDate,
                status: 'PENDING',
                created_by: actorInfo.id,
                production_metadata: {
                  workflow_version: WORKFLOW_VERSION,
                  costing_mode: 'PENDING_FIFO_EXECUTION',
                  scale_factor: scaledPlan.scaleFactor,
                  requested_output_qty: scaledPlan.requestedOutputQty,
                  ...(submissionShortageAck ? { submission_shortage_ack: submissionShortageAck } : {}),
                },
                status_history: [
                  {
                    status: 'PENDING',
                    action: 'SUBMITTED',
                    at: nowIso,
                    actor: actorSummary,
                    ...(cleanNotes ? { notes: cleanNotes } : {}),
                    ...(submissionShortageAck ? { shortage_acknowledged: true } : {}),
                  },
                ],
              },
              { transaction },
            );

            const hydrated = await hydrateConversionRecords(pendingRecord, { transaction });
            const responsePayload = {
              success: true,
              data: {
                workflow_outcome: 'PENDING_APPROVAL',
                conversion_record: hydrated,
                conversion_ref: pendingRecord.conversion_ref,
                movements_created: 0,
              },
              message: 'Conversion submitted for administrator approval',
            };

            return {
              referenceType: 'CONVERSION_RECORD',
              referenceId: pendingRecord.id,
              responsePayload,
            };
          }

          // Branch B: ADMIN / SUPER_ADMIN -> Create locked record & execute immediately in same transaction
          const initialRecord = await ConversionRecord.create(
            {
              conversion_ref: conversionRef,
              template_id: template.id,
              template_name: template.template_name,
              template_version: appliedTemplateVersion,
              inputs: scaledPlan.scaledInputs,
              outputs: scaledPlan.scaledOutputs,
              total_input_cost: 0,
              notes: cleanNotes,
              template_snapshot: templateSnapshot,
              requested_output_qty: scaledPlan.requestedOutputQty,
              scale_factor: scaledPlan.scaleFactor,
              submission_idempotency_key: cleanKey,
              submitted_at: nowDate,
              status: 'PENDING',
              created_by: actorInfo.id,
              production_metadata: {
                workflow_version: WORKFLOW_VERSION,
                costing_mode: 'PENDING_FIFO_EXECUTION',
              },
              status_history: [
                {
                  status: 'PENDING',
                  action: 'SUBMITTED',
                  at: nowIso,
                  actor: actorSummary,
                  ...(cleanNotes ? { notes: cleanNotes } : {}),
                },
              ],
            },
            { transaction },
          );

          await ConversionRecord.findByPk(initialRecord.id, {
            transaction,
            lock: transaction.LOCK.UPDATE,
          });

          const execResult = await executeLockedConversionRecord({
            record: initialRecord,
            actorInfo,
            operation: 'EXECUTE_IMMEDIATE',
            ackTargetType: 'TEMPLATE',
            ackTargetId: template.id,
            negativeStockAckToken: ackToken,
            isAutoApproved: true,
            approvalRemarks: payload.approval_remarks ? String(payload.approval_remarks).trim() : null,
            checkReplayAfterLock,
            nowMs,
            transaction,
          });

          if (execResult?.replayedResult) {
            return execResult.replayedResult;
          }

          const hydrated = await hydrateConversionRecords(initialRecord, {
            includeMovements: true,
            transaction,
          });

          const responsePayload = {
            success: true,
            data: {
              workflow_outcome: 'COMPLETED',
              conversion_record: hydrated,
              conversion_ref: initialRecord.conversion_ref,
              movements_created: execResult.outMovements.length + execResult.inMovements.length,
              matched_fifo_qty: execResult.matchedQty,
              unmatched_fifo_qty: execResult.unmatchedQty,
              total_input_cost: execResult.totalInputCost4dp,
              exact_fifo_input_cost_8dp: formatScaled8BigInt(execResult.exactTotalCostScaled8),
              valuation_basis: execResult.valuationBasis,
            },
            message: 'Conversion executed successfully',
          };

          return {
            referenceType: 'CONVERSION_RECORD',
            referenceId: initialRecord.id,
            responsePayload,
          };
        },
      });
    },

    // Compatibility alias for /conversion/execute and /production/execute
    async executeProduction(payload = {}, options = {}) {
      return this.submitConversion(payload, options);
    },

    // =========================================================================
    // SIDE C — ADMIN PENDING QUEUE, APPROVAL & REJECTION
    // =========================================================================
    async listPendingConversions({ page = 1, limit = 20, search = '' } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 20));
      const offset = (safePage - 1) * safeLimit;
      const where = { status: 'PENDING' };

      const cleanSearch = String(search || '').trim();
      if (cleanSearch) {
        where[Op.or] = [
          { conversion_ref: { [Op.iLike]: `%${cleanSearch}%` } },
          { template_name: { [Op.iLike]: `%${cleanSearch}%` } },
        ];
      }

      const { rows, count } = await ConversionRecord.findAndCountAll({
        where,
        limit: safeLimit,
        offset,
        order: [
          ['submitted_at', 'ASC'],
          ['id', 'ASC'],
        ],
      });

      const hydrated = await hydrateConversionRecords(rows);

      // Batch-compute live stock status across all pending input identities in one query
      const allInputIdentities = [];
      for (const rec of hydrated) {
        const inputs = rec.template_snapshot?.scaled_inputs || rec.inputs || [];
        for (const inp of inputs) {
          allInputIdentities.push({ item_type: inp.item_type, fk_id: inp.fk_id });
        }
      }
      const balancesMap = allInputIdentities.length
        ? await inventoryCoreApi.getBalances(allInputIdentities)
        : new Map();

      const withLiveStock = hydrated.map((rec) => {
        const inputs = rec.template_snapshot?.scaled_inputs || rec.inputs || [];
        const { lineStatuses, shortages } = computeLiveShortagesFromBalances(inputs, balancesMap);
        return {
          ...rec,
          live_stock: {
            has_live_shortage: shortages.length > 0,
            shortage_count: shortages.length,
            inputs: lineStatuses,
            shortages,
          },
        };
      });

      return {
        success: true,
        data: withLiveStock,
        total: count,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(count / safeLimit) || 1,
      };
    },

    async getPendingConversionById(id, { actor = null, nowMs = Date.now() } = {}) {
      const record = await ConversionRecord.findByPk(id);
      if (!record) {
        throw new ConversionDomainError('Conversion record not found', 404, 'RECORD_NOT_FOUND');
      }
      if (record.status !== 'PENDING') {
        throw new ConversionDomainError(
          `Conversion ${record.conversion_ref} is ${record.status}, not PENDING`,
          409,
          'CONVERSION_NOT_PENDING',
        );
      }

      const hydrated = await hydrateConversionRecords(record);
      const scaledInputs = hydrated.template_snapshot?.scaled_inputs || hydrated.inputs || [];
      const requestedOutputQty = roundQty(
        hydrated.requested_output_qty ??
          hydrated.template_snapshot?.requested_output_qty ??
          hydrated.outputs?.[0]?.qty ??
          0,
      );
      const scaleFactor = roundScaleFactor(
        hydrated.scale_factor ?? hydrated.template_snapshot?.scale_factor ?? 1,
      );

      const balancesMap = await inventoryCoreApi.getBalances(scaledInputs);
      const { lineStatuses, shortages } = computeLiveShortagesFromBalances(scaledInputs, balancesMap);

      let ackInfo = null;
      if (shortages.length > 0 && actor?.id) {
        const actorInfo = resolveActor(actor);
        ackInfo = createNegativeStockAckToken({
          actorId: actorInfo.id,
          operation: 'APPROVE_PENDING',
          targetType: 'CONVERSION_RECORD',
          targetId: record.id,
          requestedOutputQty,
          scaleFactor,
          scaledInputs,
          shortages,
          nowMs,
        });
      }

      return {
        success: true,
        data: {
          ...hydrated,
          live_stock: {
            has_live_shortage: shortages.length > 0,
            shortage_count: shortages.length,
            inputs: lineStatuses,
            shortages,
            negative_stock_ack_token: ackInfo ? ackInfo.token : null,
            negative_stock_ack_expires_at: ackInfo ? ackInfo.expiresAt : null,
          },
        },
      };
    },

    async approvePendingConversion(
      recordId,
      payload = {},
      { idempotencyKey = null, actor = null, nowMs = Date.now() } = {},
    ) {
      const actorInfo = resolveActor(actor);
      if (!actorInfo.isAdminOrAbove) {
        throw new ConversionDomainError('Administrator role required', 403, 'FORBIDDEN');
      }
      const numericId = Number(recordId);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        throw new ConversionDomainError('Valid conversion record ID is required', 400, 'INVALID_RECORD_ID');
      }

      const cleanRemarks = payload.approval_remarks ? String(payload.approval_remarks).trim() : null;
      const canonicalPayload = {
        actor_id: actorInfo.id,
        record_id: numericId,
        approval_remarks: cleanRemarks,
      };

      return withIdempotencyProtection({
        operation: 'APPROVE_CONVERSION',
        idempotencyKey: idempotencyKey || payload.idempotency_key,
        canonicalPayload,
        run: async ({ transaction, checkReplayAfterLock }) => {
          const record = await ConversionRecord.findByPk(numericId, {
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!record) {
            throw new ConversionDomainError('Conversion record not found', 404, 'RECORD_NOT_FOUND');
          }

          const replayAfterRecordLock = await checkReplayAfterLock();
          if (replayAfterRecordLock) {
            return replayAfterRecordLock;
          }

          // Strict guard: historical COMPLETED or REJECTED records can NEVER be re-executed or rewritten
          if (record.status !== 'PENDING') {
            throw new ConversionDomainError(
              `Conversion ${record.conversion_ref} is already ${record.status} and cannot be approved`,
              409,
              'CONVERSION_NOT_PENDING',
            );
          }

          const execResult = await executeLockedConversionRecord({
            record,
            actorInfo,
            operation: 'APPROVE_PENDING',
            ackTargetType: 'CONVERSION_RECORD',
            ackTargetId: record.id,
            negativeStockAckToken: payload.negative_stock_ack_token || null,
            isAutoApproved: false,
            approvalRemarks: cleanRemarks,
            checkReplayAfterLock,
            nowMs,
            transaction,
          });

          if (execResult?.replayedResult) {
            return execResult.replayedResult;
          }

          const hydrated = await hydrateConversionRecords(record, {
            includeMovements: true,
            transaction,
          });

          const responsePayload = {
            success: true,
            data: {
              workflow_outcome: 'COMPLETED',
              conversion_record: hydrated,
              conversion_ref: record.conversion_ref,
              movements_created: execResult.outMovements.length + execResult.inMovements.length,
              matched_fifo_qty: execResult.matchedQty,
              unmatched_fifo_qty: execResult.unmatchedQty,
              total_input_cost: execResult.totalInputCost4dp,
              exact_fifo_input_cost_8dp: formatScaled8BigInt(execResult.exactTotalCostScaled8),
              valuation_basis: execResult.valuationBasis,
            },
            message: 'Pending conversion approved and executed successfully',
          };

          return {
            referenceType: 'CONVERSION_RECORD',
            referenceId: record.id,
            responsePayload,
          };
        },
      });
    },

    async rejectPendingConversion(
      recordId,
      payload = {},
      { idempotencyKey = null, actor = null, nowMs = Date.now() } = {},
    ) {
      const actorInfo = resolveActor(actor);
      if (!actorInfo.isAdminOrAbove) {
        throw new ConversionDomainError('Administrator role required', 403, 'FORBIDDEN');
      }
      const numericId = Number(recordId);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        throw new ConversionDomainError('Valid conversion record ID is required', 400, 'INVALID_RECORD_ID');
      }

      const cleanReason = String(payload.rejection_reason ?? payload.reason ?? '').trim();
      const canonicalPayload = {
        actor_id: actorInfo.id,
        record_id: numericId,
        rejection_reason: cleanReason || null,
      };

      return withIdempotencyProtection({
        operation: 'REJECT_CONVERSION',
        idempotencyKey: idempotencyKey || payload.idempotency_key,
        canonicalPayload,
        run: async ({ transaction, checkReplayAfterLock }) => {
          if (!cleanReason) {
            throw new ConversionDomainError(
              'A rejection_reason is required when rejecting a pending conversion',
              400,
              'REJECTION_REASON_REQUIRED',
            );
          }

          const record = await ConversionRecord.findByPk(numericId, {
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!record) {
            throw new ConversionDomainError('Conversion record not found', 404, 'RECORD_NOT_FOUND');
          }

          const replayAfterLock = await checkReplayAfterLock();
          if (replayAfterLock) {
            return replayAfterLock;
          }

          if (record.status !== 'PENDING') {
            throw new ConversionDomainError(
              `Conversion ${record.conversion_ref} is already ${record.status} and cannot be rejected`,
              409,
              'CONVERSION_NOT_PENDING',
            );
          }

          const nowDate = new Date(nowMs);
          const nowIso = nowDate.toISOString();
          const existingHistory = Array.isArray(record.status_history) ? [...record.status_history] : [];
          existingHistory.push({
            status: 'REJECTED',
            action: 'REJECTED',
            at: nowIso,
            actor: {
              id: actorInfo.id,
              email: actorInfo.email,
              name: actorInfo.name,
              role: actorInfo.role,
            },
            reason: cleanReason,
          });

          const prevMeta = record.production_metadata && typeof record.production_metadata === 'object'
            ? record.production_metadata
            : {};

          await record.update(
            {
              status: 'REJECTED',
              rejected_by: actorInfo.id,
              rejected_at: nowDate,
              rejection_reason: cleanReason,
              updated_by: actorInfo.id,
              production_metadata: {
                ...prevMeta,
                workflow_version: WORKFLOW_VERSION,
                costing_mode: 'REJECTED_NOT_EXECUTED',
              },
              status_history: existingHistory,
            },
            { transaction },
          );

          const hydrated = await hydrateConversionRecords(record, { transaction });
          const responsePayload = {
            success: true,
            data: {
              workflow_outcome: 'REJECTED',
              conversion_record: hydrated,
              conversion_ref: record.conversion_ref,
              movements_created: 0,
            },
            message: 'Pending conversion rejected; no inventory movements were created',
          };

          return {
            referenceType: 'CONVERSION_RECORD',
            referenceId: record.id,
            responsePayload,
          };
        },
      });
    },

    // =========================================================================
    // SIDE D — ROLE-SCOPED CONVERSION HISTORY & RECORD DETAIL
    // =========================================================================
    async listRecords({
      page = 1,
      limit = 20,
      status = 'ALL',
      search = '',
      created_by = null,
      date_from,
      date_to,
      actor = null,
    } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 20));
      const offset = (safePage - 1) * safeLimit;
      const where = {};

      if (actor) {
        const actorInfo = resolveActor(actor);
        if (!actorInfo.isAdminOrAbove) {
          // Strict Decision 4: USER sees only own submissions
          where.created_by = actorInfo.id;
        } else if (created_by != null && Number(created_by) > 0) {
          where.created_by = Number(created_by);
        }
      }

      if (status && String(status).toUpperCase() !== 'ALL') {
        where.status = String(status).toUpperCase();
      }

      const cleanSearch = String(search || '').trim();
      if (cleanSearch) {
        where[Op.or] = [
          { conversion_ref: { [Op.iLike]: `%${cleanSearch}%` } },
          { template_name: { [Op.iLike]: `%${cleanSearch}%` } },
        ];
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

      const hydrated = await hydrateConversionRecords(rows);

      return {
        success: true,
        data: hydrated,
        total: count,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(count / safeLimit) || 1,
      };
    },

    async getRecordById(id, { actor = null } = {}) {
      const where = { id: Number(id) };
      if (!Number.isInteger(where.id) || where.id <= 0) {
        throw new ConversionDomainError('Conversion record not found', 404, 'RECORD_NOT_FOUND');
      }

      if (actor) {
        const actorInfo = resolveActor(actor);
        if (!actorInfo.isAdminOrAbove) {
          where.created_by = actorInfo.id;
        }
      }

      const record = await ConversionRecord.findOne({
        where,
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

      const hydrated = await hydrateConversionRecords(record, { includeMovements: true });
      return { success: true, data: hydrated };
    },
  };
}
