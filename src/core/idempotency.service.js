import crypto from 'node:crypto';
import { IdempotencyKey } from '../models/idempotency-key.model.js';

export class IdempotencyConflictError extends Error {
  constructor(message, status = 409, code = 'IDEMPOTENCY_CONFLICT') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const canonicalize = (value) => {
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
};

export const hashPayload = (payload) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalize(payload ?? {})))
    .digest('hex');

export const IdempotencyService = {
  hashPayload,

  async findReplay({ operation, idempotencyKey, payload, transaction }) {
    const cleanKey = String(idempotencyKey || '').trim();
    if (!cleanKey) return null;

    const hash = hashPayload(payload);
    const existing = await IdempotencyKey.findOne({
      where: { operation, idempotency_key: cleanKey },
      transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });

    if (!existing) return null;
    if (existing.request_hash !== hash) {
      throw new IdempotencyConflictError(
        `Idempotency key "${cleanKey}" was already used with a different request payload`,
        409,
        'IDEMPOTENCY_KEY_REUSED',
      );
    }
    return existing;
  },

  async record({
    operation,
    idempotencyKey,
    payload,
    billId = null,
    referenceType = null,
    referenceId = null,
    responseSnapshot = null,
    transaction,
  }) {
    const cleanKey = String(idempotencyKey || '').trim();
    if (!cleanKey) return null;

    return IdempotencyKey.create(
      {
        operation,
        idempotency_key: cleanKey,
        request_hash: hashPayload(payload),
        bill_id: billId,
        reference_type: referenceType,
        reference_id: referenceId != null ? String(referenceId) : null,
        response_snapshot: responseSnapshot,
        status: 'COMPLETED',
      },
      { transaction },
    );
  },
};

export default IdempotencyService;
