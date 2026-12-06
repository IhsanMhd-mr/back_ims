/**
 * Deterministic fixed-scale decimal helpers for inventory quantities (4 dp)
 * and monetary amounts (2 dp). Avoids IEEE-754 binary floating-point drift
 * (e.g. 0.1 + 0.2 !== 0.30000000000000004).
 */
const QTY_SCALE = 10000;
const MONEY_SCALE = 100;

export function roundQty(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * QTY_SCALE) / QTY_SCALE;
}

export function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * MONEY_SCALE) / MONEY_SCALE;
}

export function addQty(a, b) {
  return Math.round((Number(a || 0) * QTY_SCALE) + (Number(b || 0) * QTY_SCALE)) / QTY_SCALE;
}

export function subQty(a, b) {
  return Math.round((Number(a || 0) * QTY_SCALE) - (Number(b || 0) * QTY_SCALE)) / QTY_SCALE;
}

export function mulQty(a, b) {
  return roundQty(Number(a || 0) * Number(b || 0));
}
