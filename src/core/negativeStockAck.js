import crypto from 'node:crypto';
import config from '../config/env.js';

export const NEGATIVE_STOCK_ACK_TTL_MS = 5 * 60 * 1000;

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function buildShortageClaimsDigest({ actorId, operation, targetId = null, items = [], shortages = [] }) {
  const canonical = canonicalize({
    v: 1,
    actor_id: actorId ?? null,
    operation,
    target_id: targetId ?? null,
    items: (items || [])
      .map((i) => ({
        item_type: String(i.item_type || 'PRODUCT').toUpperCase(),
        fk_id: Number(i.fk_id || i.product_id),
        qty: Number(i.qty ?? i.quantity ?? 0),
      }))
      .sort((a, b) => a.fk_id - b.fk_id),
    shortages: (shortages || [])
      .map((s) => ({
        fk_id: Number(s.fk_id || s.product_id),
        available_qty: Number(s.available_qty ?? 0),
        requested_qty: Number(s.requested_qty ?? 0),
        resulting_qty: Number(s.resulting_qty ?? 0),
      }))
      .sort((a, b) => a.fk_id - b.fk_id),
  });
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function createNegativeStockAckToken(params, nowMs = Date.now()) {
  const secret = String(config.auth?.jwtSecret || process.env.JWT_SECRET || 'ims-dev-secret');
  const ch = buildShortageClaimsDigest(params);
  const exp = nowMs + NEGATIVE_STOCK_ACK_TTL_MS;
  const payloadB64 = Buffer.from(JSON.stringify({ v: 1, iat: nowMs, exp, ch })).toString('base64url');
  const sigB64 = crypto.createHmac('sha256', secret).update(`neg-stock-ack-v1.${payloadB64}`).digest('base64url');
  return {
    token: `nsa1.${payloadB64}.${sigB64}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifyNegativeStockAckToken(token, params, nowMs = Date.now()) {
  if (!token || typeof token !== 'string' || !token.startsWith('nsa1.')) {
    return { valid: false, reason: 'MISSING_TOKEN' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, reason: 'MALFORMED_TOKEN' };
  const [, payloadB64, sigB64] = parts;
  const secret = String(config.auth?.jwtSecret || process.env.JWT_SECRET || 'ims-dev-secret');
  const expectedSig = crypto.createHmac('sha256', secret).update(`neg-stock-ack-v1.${payloadB64}`).digest();
  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false, reason: 'MALFORMED_SIG' };
  }
  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'MALFORMED_PAYLOAD' };
  }
  if (!payload || payload.exp < nowMs) {
    return { valid: false, reason: 'EXPIRED_TOKEN' };
  }
  const expectedDigest = buildShortageClaimsDigest(params);
  if (payload.ch !== expectedDigest) {
    return { valid: false, reason: 'STALE_OR_MISMATCHED_CLAIMS' };
  }
  return { valid: true, payload };
}
