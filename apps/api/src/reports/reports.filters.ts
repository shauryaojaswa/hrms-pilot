/**
 * FILTER VALIDATION for the four reports.
 *
 * The API trusts its own code, never the query string. Every filter is
 * checked here before it reaches SQL:
 *
 *   - an unknown key is a 400, not a filter that was silently ignored - a
 *     typo in `locationId` must not answer with the whole company;
 *   - a uuid must be a uuid, a date must be a real YYYY-MM-DD date (the 31st
 *     of February is refused), an enum must be one of its values;
 *   - `from`/`to` on the joiners-leavers report are REQUIRED, and `from` may
 *     not be after `to`.
 *
 * The same function reads a saved view's stored filters, so a preset can hold
 * exactly what a query string may: the whitelist is one list, not two.
 */
import { BadRequestException } from '@nestjs/common';
import { isDateString, isUuid } from '../common/validation.js';
import { EMPLOYMENT_TYPES } from '../employees/employees.validation.js';
import {
  EMPLOYEE_STATUSES,
  REPORT_KINDS,
  type ReportFilters,
  type ReportFormat,
  type ReportKind,
} from './reports.types.js';

/** The filters each report allows. Nothing else is accepted. */
export const REPORT_FILTER_KEYS: Record<ReportKind, readonly string[]> = {
  'employee-master': ['status', 'locationId', 'departmentId', 'employmentType', 'joinedFrom', 'joinedTo'],
  headcount: ['locationId'],
  'joiners-leavers': ['from', 'to', 'kind'],
  'leave-balances': ['locationId'],
};

/** The report kind, when it is one of the four. */
export function requireReportKind(value: unknown): ReportKind {
  if (typeof value !== 'string' || !(REPORT_KINDS as readonly string[]).includes(value)) {
    throw new BadRequestException(`report must be one of ${REPORT_KINDS.join(', ')}`);
  }
  return value as ReportKind;
}

/** The output format, JSON when absent. */
export function readFormat(value: unknown): ReportFormat {
  if (value === undefined || value === null || value === '') return 'json';
  if (typeof value !== 'string' || !['json', 'csv', 'xlsx', 'pdf'].includes(value)) {
    throw new BadRequestException('format must be json, csv, xlsx or pdf');
  }
  return value as ReportFormat;
}

/**
 * A report's filters, checked.
 *
 * `partial` is for a saved view: it stores a preset, so a required period may
 * be chosen when the view is run. The report itself always requires it.
 */
export function readFilters(
  kind: ReportKind,
  raw: Record<string, unknown>,
  options: { partial?: boolean } = {},
): ReportFilters {
  const allowed = new Set(REPORT_FILTER_KEYS[kind]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new BadRequestException(`unknown filter "${key}" for report ${kind}`);
    }
  }

  const text = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') {
      throw new BadRequestException(`${key} must be a single string value`);
    }
    return value.trim() === '' ? undefined : value.trim();
  };
  const uuid = (key: string): string | undefined => {
    const value = text(key);
    if (value !== undefined && !isUuid(value)) {
      throw new BadRequestException(`${key} must be a uuid`);
    }
    return value;
  };
  const date = (key: string): string | undefined => {
    const value = text(key);
    if (value !== undefined && !isDateString(value)) {
      throw new BadRequestException(`${key} must be a YYYY-MM-DD date`);
    }
    return value;
  };

  const filters: ReportFilters = {};
  const set = <K extends keyof ReportFilters>(key: K, value: ReportFilters[K]): void => {
    if (value !== undefined) filters[key] = value;
  };

  if (kind === 'employee-master') {
    const status = text('status');
    if (status !== undefined) {
      const normalized = status.toUpperCase();
      if (!(EMPLOYEE_STATUSES as readonly string[]).includes(normalized)) {
        throw new BadRequestException(`status must be one of ${EMPLOYEE_STATUSES.join(', ')}`);
      }
      filters.status = normalized;
    }
    set('locationId', uuid('locationId'));
    set('departmentId', uuid('departmentId'));
    const employmentType = text('employmentType');
    if (employmentType !== undefined) {
      const normalized = employmentType.toUpperCase();
      if (!(EMPLOYMENT_TYPES as readonly string[]).includes(normalized)) {
        throw new BadRequestException(`employmentType must be one of ${EMPLOYMENT_TYPES.join(', ')}`);
      }
      filters.employmentType = normalized;
    }
    set('joinedFrom', date('joinedFrom'));
    set('joinedTo', date('joinedTo'));
    if (filters.joinedFrom && filters.joinedTo && filters.joinedFrom > filters.joinedTo) {
      throw new BadRequestException('joinedFrom must not be after joinedTo');
    }
    return filters;
  }

  if (kind === 'headcount') {
    set('locationId', uuid('locationId'));
    return filters;
  }

  if (kind === 'joiners-leavers') {
    const from = date('from');
    const to = date('to');
    if (!options.partial && from === undefined) {
      throw new BadRequestException('from is required (YYYY-MM-DD)');
    }
    if (!options.partial && to === undefined) {
      throw new BadRequestException('to is required (YYYY-MM-DD)');
    }
    if (from && to && from > to) {
      throw new BadRequestException('from must not be after to');
    }
    set('from', from);
    set('to', to);
    const kindValue = text('kind');
    if (kindValue !== undefined) {
      const normalized = kindValue.toLowerCase();
      if (normalized !== 'joiners' && normalized !== 'leavers' && normalized !== 'both') {
        throw new BadRequestException('kind must be joiners, leavers or both');
      }
      filters.kind = normalized;
    } else {
      filters.kind = 'both';
    }
    return filters;
  }

  set('locationId', uuid('locationId'));
  return filters;
}

/** `key=value; ...` for a file's header - the filter state the file was made with. */
export function describeFilters(filters: ReportFilters): string {
  const parts = Object.entries(filters)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${String(value)}`);
  return parts.length === 0 ? '(none)' : parts.join('; ');
}
