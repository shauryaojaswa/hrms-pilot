/**
 * Reference-data types, API helpers and shared validation for the setup screens.
 */
import { api } from '@/lib/api';

export interface LegalEntity {
  id: string;
  name: string;
  gstin?: string | null;
  pan?: string | null;
  tan?: string | null;
  pfCode?: string | null;
  esiCode?: string | null;
  addressLines?: string[];
}

export interface WorkLocation {
  id: string;
  entityId: string;
  name: string;
  stateCode: string;
  localBody?: string | null;
  statutory?: Record<string, unknown>;
}

export interface Department {
  id: string;
  name: string;
  parentId?: string | null;
}

export interface Designation {
  id: string;
  name: string;
  isSupervisory?: boolean;
  isManagerial?: boolean;
}

export interface Shift {
  id: string;
  locationId?: string | null;
  name: string;
  startTime: string;
  endTime: string;
  crossesMidnight?: boolean;
  breakMinutes?: number;
  graceMinutes?: number;
  halfDayMinutes?: number;
  fullDayMinutes?: number;
  otAfterMinutes?: number;
  otEnabled?: boolean;
  weeklyOffs?: number[];
}

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Reference lists come back as `{ items }`; accept a bare array too. */
export async function listRef<T>(path: string): Promise<T[]> {
  const response = await api.get<{ items?: T[] } | T[]>(path);
  return Array.isArray(response) ? response : (response.items ?? []);
}

/**
 * What we can say about a state's statutory deductions without guessing.
 * Only states whose rules are actually encoded in the payroll engine appear here.
 */
const STATE_NOTES: Record<string, string> = {
  MH: 'Maharashtra: PT ₹200/month above ₹10,000 (₹300 in February); women exempt up to ₹25,000. LWF ₹25 employee + ₹75 employer per half-year.',
  KA: 'Karnataka: PT ₹200/month above ₹25,000 (₹300 in February). LWF ₹50 employee + ₹100 employer per year.',
  TN: 'Tamil Nadu: PT is levied by the local body; Greater Chennai Corporation slabs run to ₹1,250 per half-year. LWF ₹20 employee + ₹40 employer per year.',
};

export function statutoryPreview(stateCode: string, localBody: string): string[] {
  const code = stateCode.trim().toUpperCase();
  const notes: string[] = [];
  const note = STATE_NOTES[code];
  if (note) notes.push(note);
  if (code === 'TN') {
    notes.push(
      localBody.trim().toUpperCase() === 'GCC'
        ? 'Local body GCC: the Greater Chennai Corporation professional-tax slabs apply.'
        : 'Local body: only GCC rates are known to this app; other corporations and panchayats set their own slabs within the state ceiling.',
    );
  }
  return notes;
}

// ───────────────────────── validation ─────────────────────────

export function validateRequired(value: string, label: string): string | null {
  return value.trim().length === 0 ? `${label} is required.` : null;
}

export function validateStateCode(value: string): string | null {
  return /^[A-Z]{2}$/.test(value.trim().toUpperCase())
    ? null
    : 'State code must be two letters, e.g. MH, KA or TN.';
}

/** GSTIN is 15 characters: 2-digit state + PAN + entity number + Z + check digit. */
export function validateGstin(value: string): string | null {
  if (!value.trim()) return null;
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}$/.test(value.trim().toUpperCase())
    ? null
    : 'GSTIN should be 15 characters, e.g. 27ABCDE1234F1Z5.';
}

export function validatePan(value: string): string | null {
  if (!value.trim()) return null;
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(value.trim().toUpperCase())
    ? null
    : 'PAN should be 10 characters: 5 letters, 4 digits, 1 letter.';
}

/** TAN is 10 characters: 4 letters, 5 digits, 1 letter - e.g. PNEA12345C. */
export function validateTan(value: string): string | null {
  if (!value.trim()) return null;
  return /^[A-Z]{4}[0-9]{5}[A-Z]$/.test(value.trim().toUpperCase())
    ? null
    : 'TAN should be 10 characters: 4 letters, 5 digits, 1 letter, e.g. PNEA12345C.';
}

export function validateNonNegativeInteger(value: string, label: string): string | null {
  if (!value.trim()) return `${label} is required.`;
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 0 ? null : `${label} must be a whole number ≥ 0.`;
}

/** Trim, uppercase where the field is a code, and drop empties so PATCH does not blank a column. */
export function clean(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function cleanUpper(value: string): string | undefined {
  const cleaned = clean(value);
  return cleaned ? cleaned.toUpperCase() : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'Request failed';
}
