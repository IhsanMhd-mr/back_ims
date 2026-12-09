/**
 * Deterministic fixed-scale decimal helpers for inventory quantities (4 dp)
 * and monetary amounts (2 dp). Avoids IEEE-754 binary floating-point drift
 * (e.g. 0.1 + 0.2 !== 0.30000000000000004).
 */
const QTY_SCALE = 10000;
const QTY_3_SCALE = 1000;
const COST_SCALE = 10000;
const MONEY_SCALE = 100;
const SCALE_FACTOR_SCALE = 1000000;
const SCALED_4_BIGINT = 10000n;
const SCALED_8_BIGINT = 100000000n;

export const USER_QTY_MAX_DECIMALS = 3;

const UNIT_CONVERSION_TABLE = Object.freeze({
  kg: { dimension: 'mass', factorToBase: 1000n },
  g: { dimension: 'mass', factorToBase: 1n },
  l: { dimension: 'volume', factorToBase: 1000n },
  ml: { dimension: 'volume', factorToBase: 1n },
});

export class QuantityPrecisionError extends Error {
  constructor(message, status = 400, code = 'INVALID_QUANTITY_PRECISION') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function roundQty(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * QTY_SCALE) / QTY_SCALE;
}

export function roundQty3(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * QTY_3_SCALE) / QTY_3_SCALE;
}

/**
 * Validates and parses a user-entered quantity supporting up to 3 decimal places.
 * Does NOT silently round >3 decimal inputs; throws QuantityPrecisionError (HTTP 400).
 */
export function parseUserQty3(
  rawValue,
  fieldName = 'Quantity',
  { allowZero = false, allowNegative = false } = {},
) {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') {
    throw new QuantityPrecisionError(`${fieldName} is required`, 400, 'INVALID_QUANTITY');
  }

  const rawStr = typeof rawValue === 'number' ? rawValue.toString() : String(rawValue).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(rawStr)) {
    throw new QuantityPrecisionError(`${fieldName} must be a valid decimal number`, 400, 'INVALID_QUANTITY');
  }

  const num = Number(rawStr);
  if (!Number.isFinite(num)) {
    throw new QuantityPrecisionError(`${fieldName} must be a finite number`, 400, 'INVALID_QUANTITY');
  }

  const [, frac = ''] = rawStr.replace(/^[+-]/, '').split('.');
  if (frac.length > USER_QTY_MAX_DECIMALS) {
    throw new QuantityPrecisionError(
      `${fieldName} supports up to ${USER_QTY_MAX_DECIMALS} decimal places`,
      400,
      'INVALID_QUANTITY_PRECISION',
    );
  }

  if (!allowNegative && num < 0) {
    throw new QuantityPrecisionError(`${fieldName} cannot be negative`, 400, 'INVALID_QUANTITY');
  }
  if (!allowZero && !allowNegative && num <= 0) {
    throw new QuantityPrecisionError(`${fieldName} must be greater than zero`, 400, 'INVALID_QUANTITY');
  }

  return roundQty3(num);
}

function formatScaledBigIntTrimmed(scaledBigInt, scaleDigits) {
  const negative = scaledBigInt < 0n;
  const abs = negative ? -scaledBigInt : scaledBigInt;
  const base = 10n ** BigInt(scaleDigits);
  const whole = (abs / base).toString();
  if (scaleDigits === 0) return `${negative ? '-' : ''}${whole}`;
  const fracRaw = (abs % base).toString().padStart(scaleDigits, '0').replace(/0+$/, '');
  return fracRaw ? `${negative ? '-' : ''}${whole}.${fracRaw}` : `${negative ? '-' : ''}${whole}`;
}

function formatScaledBigIntFixed(scaledBigInt, scaleDigits) {
  const negative = scaledBigInt < 0n;
  const abs = negative ? -scaledBigInt : scaledBigInt;
  const base = 10n ** BigInt(scaleDigits);
  const whole = (abs / base).toString();
  if (scaleDigits === 0) return `${negative ? '-' : ''}${whole}`;
  const fracRaw = (abs % base).toString().padStart(scaleDigits, '0');
  return `${negative ? '-' : ''}${whole}.${fracRaw}`;
}

/**
 * Exact BigInt unit conversion (kg <-> g, l <-> ml) without IEEE-754 float drift
 * and without reinterpreting numeric values across units.
 */
export function convertQuantityUnit(
  rawValue,
  fromUnit,
  toUnit,
  { maxDecimals = USER_QTY_MAX_DECIMALS } = {},
) {
  const fromKey = String(fromUnit || '').trim().toLowerCase();
  const toKey = String(toUnit || '').trim().toLowerCase();
  const rawStr = rawValue === null || rawValue === undefined ? '' : String(rawValue).trim();

  if (!rawStr) {
    return { ok: true, converted: false, value: null, formatted: '' };
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(rawStr)) {
    return { ok: false, code: 'INVALID_QUANTITY', message: 'Quantity must be a valid number' };
  }
  if (!fromKey || !toKey || fromKey === toKey) {
    return { ok: true, converted: false, value: Number(rawStr), formatted: rawStr };
  }

  const fromSpec = UNIT_CONVERSION_TABLE[fromKey];
  const toSpec = UNIT_CONVERSION_TABLE[toKey];
  if (!fromSpec || !toSpec || fromSpec.dimension !== toSpec.dimension) {
    return {
      ok: true,
      converted: false,
      incompatible: true,
      value: Number(rawStr),
      formatted: rawStr,
    };
  }

  const negative = rawStr.startsWith('-');
  const unsigned = rawStr.replace(/^[+-]/, '');
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const inputScale = fracPart.length;
  const digits = `${intPart || '0'}${fracPart}`.replace(/^0+(?=\d)/, '') || '0';
  const signedScaled = (negative ? -1n : 1n) * BigInt(digits);

  const numerator = signedScaled * fromSpec.factorToBase;
  const denominator = (10n ** BigInt(inputScale)) * toSpec.factorToBase;
  const targetScaleFactor = 10n ** BigInt(maxDecimals);

  if ((numerator * targetScaleFactor) % denominator !== 0n) {
    const exactScale = inputScale + 3;
    const exactScaled = (numerator * (10n ** BigInt(exactScale))) / denominator;
    const exactDecimal = formatScaledBigIntTrimmed(exactScaled, exactScale);
    return {
      ok: false,
      code: 'UNIT_CONVERSION_PRECISION_EXCEEDED',
      exactDecimal,
      message: `Converting ${rawStr} ${fromKey} to ${toKey} equals ${exactDecimal} ${toKey}, which exceeds ${maxDecimals} decimal places`,
    };
  }

  const targetScaled = (numerator * targetScaleFactor) / denominator;
  const formatted = fromSpec.factorToBase < toSpec.factorToBase
    ? formatScaledBigIntFixed(targetScaled, maxDecimals)
    : formatScaledBigIntTrimmed(targetScaled, maxDecimals);
  return {
    ok: true,
    converted: true,
    value: Number(formatted),
    formatted,
  };
}

export function roundUnitCost(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * COST_SCALE) / COST_SCALE;
}

export function roundScaleFactor(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * SCALE_FACTOR_SCALE) / SCALE_FACTOR_SCALE;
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

export function toScaled4BigInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0) return 0n;
  const sign = num < 0 ? -1n : 1n;
  const absScaled = Math.round((Math.abs(num) + Number.EPSILON) * 10000);
  return sign * BigInt(absScaled);
}

export function fromScaled4BigInt(bigVal) {
  return Number(BigInt(bigVal)) / Number(SCALED_4_BIGINT);
}

export function formatScaled8BigInt(bigVal) {
  const raw = BigInt(bigVal);
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / SCALED_8_BIGINT;
  const frac = String(abs % SCALED_8_BIGINT).padStart(8, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}
