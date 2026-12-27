/**
 * PAYE number / RSA PIN helpers, built around the real schedules the business uses.
 *
 * What the real files taught us:
 *  - PAYE numbers come in many shapes: "N-4784914", "N -5372420" (stray space), "RTT10414372",
 *    10-digit numbers such as "6105438912", and phone-like "0767 545 3190".
 *  - Excel often wrecks long numeric IDs: "2512410000000.00" is a 13-digit number that Excel rounded
 *    through scientific notation, so the real digits are gone. These must be flagged, not accepted.
 *  - RSA PINs are "PEN" + 12 digits, but arrive in mixed case ("Pen110024279632").
 */
export function normalisePaye(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/\.0+$/, ''); // "6105438912.00" -> "6105438912"
}

export function normaliseRsa(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

/** null when the number is usable, otherwise why it isn't. */
export function payeProblem(value) {
  const n = normalisePaye(value);
  if (!n) return 'MISSING';
  if (/^\d{11,}$/.test(n) && /0{6,}$/.test(n)) return 'TRUNCATED';
  if (!/^[A-Z0-9][A-Z0-9\-/]{4,24}$/.test(n)) return 'BAD_FORMAT';
  return null;
}

export function rsaProblem(value) {
  const n = normaliseRsa(value);
  if (!n) return 'MISSING';
  if (!/^PEN\d{12}$/.test(n)) return 'BAD_FORMAT';
  return null;
}

export const isValidPaye = (v) => payeProblem(v) === null;
export const isValidRsa = (v) => rsaProblem(v) === null;

export const PROBLEM_TEXT = {
  PAYE: {
    MISSING: 'no PAYE number',
    TRUNCATED: 'the number looks cut short by Excel (many trailing zeros) — re-enter it as text',
    BAD_FORMAT: "doesn't look like a PAYE / tax number",
  },
  PENSION: {
    MISSING: 'no RSA PIN',
    BAD_FORMAT: "doesn't look like an RSA PIN (PEN + 12 digits)",
  },
};

export const problemFor = (type, value) => (type === 'PAYE' ? payeProblem(value) : rsaProblem(value));
export const normaliseFor = (type, value) => (type === 'PAYE' ? normalisePaye(value) : normaliseRsa(value));
