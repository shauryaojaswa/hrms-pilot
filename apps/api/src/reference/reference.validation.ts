export function isStateCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value);
}

/** TAN is 10 characters: 4 letters, 5 digits, 1 letter - e.g. PNEA12345C. */
export function isTan(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{4}[0-9]{5}[A-Z]$/.test(value);
}

export function isShiftTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [h, m] = value.split(':').map(Number);
  return h! >= 0 && h! <= 23 && m! >= 0 && m! <= 59;
}

export function isUuid(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}