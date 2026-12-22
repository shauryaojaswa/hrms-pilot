/**
 * Human words for the dates and periods a message carries.
 *
 * A message is TEXT: it is read in an inbox, on a phone, by a person who is
 * not holding the payroll calendar. So the dates in a message are written
 * the way a person writes them - "12 Apr 2026", "12-13 Apr 2026",
 * "April 2026" - and never as an ISO string a machine produced.
 *
 * The API sends DATES as ISO to the screens (the web formats them with its
 * own helper); this file is for the messages, where the words ARE the
 * message.
 */

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const text = String(value).slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "2026-04-12" -> "12 Apr 2026". */
export function formatDay(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return 'an unknown date';
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * "2026-04-12" and "2026-04-13" -> "12-13 Apr 2026".
 *
 * A range inside one month keeps the month once; a range across two months
 * says both, because "30 Apr - 2 May 2026" is not the same as "30 Apr - 2
 * Apr 2026" and a person must not have to work that out.
 */
export function formatDayRange(
  start: string | null | undefined,
  end: string | null | undefined,
): string {
  const from = parseDate(start);
  const to = parseDate(end);
  if (!from) return 'an unknown period';
  if (!to) return formatDay(start);
  const sameMonth = from.getUTCFullYear() === to.getUTCFullYear() && from.getUTCMonth() === to.getUTCMonth();
  const sameYear = from.getUTCFullYear() === to.getUTCFullYear();
  if (from.getTime() === to.getTime()) return formatDay(start);
  if (sameMonth) {
    return `${from.getUTCDate()}-${to.getUTCDate()} ${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;
  }
  const toText = sameYear
    ? `${to.getUTCDate()} ${MONTHS[to.getUTCMonth()]}`
    : formatDay(end);
  return `${from.getUTCDate()} ${MONTHS[from.getUTCMonth()]} - ${toText} ${to.getUTCFullYear()}`;
}

/** "2026-04" -> "April 2026". */
export function formatMonth(period: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period ?? '').trim());
  if (!match) return 'an unknown month';
  const month = Number(match[2]);
  if (month < 1 || month > 12) return 'an unknown month';
  return `${MONTHS[month - 1]} ${match[1]}`;
}

/** "2026-04-12" -> "12 Apr 2026", for an instant in the message text. */
export function formatInstant(value: Date | string | null | undefined): string {
  if (!value) return 'an unknown time';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'an unknown time';
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * The day status in words.
 *
 * A message is read by a person, so it says "Paid leave" and never
 * "PAID_LEAVE". This is the one place in the API that writes a day status
 * as words - the screens use the design system's own `statusLabel`, and
 * there is no second vocabulary on the API side.
 */
const DAY_STATUS_LABELS: Record<string, string> = {
  PRESENT: 'Present',
  HALF_DAY: 'Half day',
  ABSENT: 'Absent',
  WEEKLY_OFF: 'Weekly off',
  HOLIDAY: 'Holiday',
  PAID_LEAVE: 'Paid leave',
  LOP_LEAVE: 'LOP leave',
  ON_DUTY: 'On duty',
  WFH: 'Work from home',
  MATERNITY: 'Maternity leave',
};

export function dayStatusLabel(status: string | null | undefined): string {
  if (!status) return 'the day you asked for';
  const key = String(status).trim().toUpperCase();
  if (DAY_STATUS_LABELS[key]) return DAY_STATUS_LABELS[key]!;
  const words = key.replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
