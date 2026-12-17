const STATUS_MAP: Record<string, string> = {
  present: 'PRESENT',
  p: 'PRESENT',
  absent: 'ABSENT',
  a: 'ABSENT',
  'half day': 'HALF_DAY',
  halfday: 'HALF_DAY',
  'half-day': 'HALF_DAY',
  hd: 'HALF_DAY',
  'weekly off': 'WEEKLY_OFF',
  weeklyoff: 'WEEKLY_OFF',
  wo: 'WEEKLY_OFF',
  off: 'WEEKLY_OFF',
  holiday: 'HOLIDAY',
  h: 'HOLIDAY',
  'paid leave': 'PAID_LEAVE',
  pl: 'PAID_LEAVE',
  'lop leave': 'LOP_LEAVE',
  lop: 'LOP_LEAVE',
  'loss of pay': 'LOP_LEAVE',
  'on duty': 'ON_DUTY',
  od: 'ON_DUTY',
  wfh: 'WFH',
  'work from home': 'WFH',
  maternity: 'MATERNITY',
  ml: 'MATERNITY',
};

export function mapStatus(raw: string): string | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (STATUS_MAP[key]) return STATUS_MAP[key]!;
  const upper = raw.trim().toUpperCase();
  const allowed = new Set([
    'PRESENT','HALF_DAY','ABSENT','WEEKLY_OFF','HOLIDAY','PAID_LEAVE','LOP_LEAVE','ON_DUTY','WFH','MATERNITY',
  ]);
  if (allowed.has(upper)) return upper;
  return null;
}

export function minutesFromHours(hours: string): number {
  if (!hours) return 0;
  const h = hours.trim();
  if (/^\d+$/.test(h)) return Number(h); // already minutes? assume minutes if integer no colon
  // if contains colon -> HH:mm
  if (h.includes(':')) {
    const [hh, mm] = h.split(':');
    return (Number(hh) || 0) * 60 + (Number(mm) || 0);
  }
  const n = Number(h);
  if (!Number.isNaN(n)) return Math.round(n * 60);
  return 0;
}
