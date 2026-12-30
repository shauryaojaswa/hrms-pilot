import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { DatabaseService } from '../db/database.service.js';
import { ValidationError, isUuid } from '../common/validation.js';
import { isStateCode, isShiftTime, isTan } from './reference.validation.js';

@Injectable()
export class ReferenceService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  // Legal entities
  async listLegalEntities(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, name, gstin, pan, tan, pf_code, esic_code, address FROM legal_entities WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map(toLegalEntityDto);
    });
  }
  async createLegalEntity(tenantId: string, body: any) {
    this.validateLegalEntity(body);
    const addressLines = readAddressLinesInput(body);
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO legal_entities (tenant_id, name, gstin, pan, tan, pf_code, esic_code, address)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
         RETURNING id, name, gstin, pan, tan, pf_code, esic_code, address`,
        [tenantId, body.name, body.gstin ?? null, body.pan ?? null, body.tan ? String(body.tan).trim().toUpperCase() : null, body.pfCode ?? body.pf_code ?? null, body.esiCode ?? body.esi_code ?? null, JSON.stringify(addressLines ? { lines: addressLines } : {})],
      );
      return toLegalEntityDto(r.rows[0]);
    });
  }

  /**
   * Edit a legal entity.
   *
   * The setup screen already offered an Edit button that PATCHed this
   * resource - and no PATCH route existed, so every edit was a 404. The TAN
   * made the gap urgent: until 0070 there was no column for it, so the tax
   * certificate printed "Not recorded" where the statute asks for the
   * employer's Tax Account Number, and there was no way to record one.
   *
   * A field that is absent is left as it is; null clears it. The TAN is
   * format-checked because the certificate prints whatever is stored, and a
   * malformed TAN on a tax certificate is worse than none.
   */
  async updateLegalEntity(tenantId: string, entityId: string, body: any) {
    if (!isUuid(entityId)) throw new ValidationError('id must be a uuid');
    if (!body || typeof body !== 'object') throw new ValidationError('body required');

    const sets: string[] = [];
    const values: unknown[] = [tenantId, entityId];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new ValidationError('name is required');
      }
      assertSpreadsheetSafeText(body.name, 'name');
      set('name', body.name.trim());
    }

    for (const [key, column] of [
      ['gstin', 'gstin'],
      ['pan', 'pan'],
      ['pfCode', 'pf_code'],
      ['pf_code', 'pf_code'],
      ['esiCode', 'esi_code'],
      ['esi_code', 'esi_code'],
    ] as const) {
      const value = body[key];
      if (value === undefined) continue;
      if (value !== null && typeof value !== 'string') {
        throw new ValidationError(`${key} must be a string or null`);
      }
      const cleaned = typeof value === 'string' ? value.trim() : '';
      if (cleaned.length > 0) assertSpreadsheetSafeText(cleaned, key);
      set(column, cleaned.length > 0 ? cleaned : null);
    }

    if (body.tan !== undefined) {
      if (body.tan !== null && typeof body.tan !== 'string') {
        throw new ValidationError('tan must be a string or null');
      }
      const cleaned = typeof body.tan === 'string' ? body.tan.trim().toUpperCase() : '';
      if (cleaned.length > 0 && !isTan(cleaned)) {
        throw new ValidationError('tan must be 10 characters: 4 letters, 5 digits, 1 letter (e.g. PNEA12345C)');
      }
      set('tan', cleaned.length > 0 ? cleaned : null);
    }

    const addressLines = readAddressLinesInput(body);
    if (addressLines !== undefined) {
      // Merge only the `lines` key so any other keys inside legal_entities.address
      // are preserved. Offer letters and payslips read `address.lines`.
      values.push(JSON.stringify(addressLines));
      sets.push(`address = COALESCE(address, '{}'::jsonb) || jsonb_build_object('lines', $${values.length}::jsonb)`);
    }

    if (sets.length === 0) {
      throw new ValidationError('no editable fields supplied');
    }
    sets.push('updated_at = now()');

    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE legal_entities SET ${sets.join(', ')}
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, name, gstin, pan, tan, pf_code, esic_code, address`,
        values,
      );
      if (r.rows.length === 0) throw new NotFoundException('legal entity not found');
      return toLegalEntityDto(r.rows[0]);
    });
  }

  // Work locations
  async listWorkLocations(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, entity_id, name, state_code, local_body, statutory FROM work_locations WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map((x: any) => ({ id: x.id, entityId: x.entity_id, name: x.name, stateCode: x.state_code, localBody: x.local_body ?? null, statutory: x.statutory ?? {} }));
    });
  }
  async createWorkLocation(tenantId: string, body: any) {
    this.validateWorkLocation(body);
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code, local_body, statutory) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING id, entity_id, name, state_code, local_body, statutory`,
        [tenantId, body.entityId, body.name, body.stateCode, body.localBody ?? null, JSON.stringify(body.statutory ?? {})],
      );
      const x = r.rows[0];
      return { id: x.id, entityId: x.entity_id, name: x.name, stateCode: x.state_code, localBody: x.local_body ?? null, statutory: x.statutory ?? {} };
    });
  }
  async updateWorkLocation(tenantId: string, locationId: string, body: any) {
    if (!isUuid(locationId)) throw new ValidationError('id must be a uuid');
    this.validateWorkLocation(body);
    assertSpreadsheetSafeText(body.name, 'name');
    if (typeof body.localBody === 'string') assertSpreadsheetSafeText(body.localBody, 'localBody');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE work_locations
            SET entity_id = $3, name = $4, state_code = $5, local_body = $6,
                statutory = COALESCE($7::jsonb, statutory), updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, entity_id, name, state_code, local_body, statutory`,
        [
          tenantId, locationId, body.entityId, body.name, body.stateCode, body.localBody ?? null,
          body.statutory === undefined ? null : JSON.stringify(body.statutory),
        ],
      );
      if (r.rows.length === 0) throw new NotFoundException('work location not found');
      const x = r.rows[0];
      return { id: x.id, entityId: x.entity_id, name: x.name, stateCode: x.state_code, localBody: x.local_body ?? null, statutory: x.statutory ?? {} };
    });
  }

  // Departments
  async listDepartments(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, name, parent_id FROM departments WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map((x: any) => ({ id: x.id, name: x.name, parentId: x.parent_id ?? undefined }));
    });
  }
  async createDepartment(tenantId: string, body: any) {
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
    // null, undefined and '' all mean "top level": a department with no
    // parent is the normal case, and the UI sends null for it. Refusing null
    // made it impossible to create a top-level department through the UI.
    if (
      body.parentId !== undefined &&
      body.parentId !== null &&
      body.parentId !== '' &&
      !isUuid(body.parentId)
    ) {
      throw new ValidationError('parentId must be a uuid');
    }
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO departments (tenant_id, name, parent_id) VALUES ($1,$2,$3) RETURNING id, name, parent_id`,
        [tenantId, body.name, body.parentId ?? null],
      );
      const x = r.rows[0];
      return { id: x.id, name: x.name, parentId: x.parent_id ?? undefined };
    });
  }
  async updateDepartment(tenantId: string, departmentId: string, body: any) {
    if (!isUuid(departmentId)) throw new ValidationError('id must be a uuid');
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
    const rawParent = body.parentId;
    if (rawParent !== undefined && rawParent !== null && rawParent !== '' && !isUuid(rawParent)) {
      throw new ValidationError('parentId must be a uuid');
    }
    const newParentId: string | null = rawParent === undefined ? null : rawParent || null;
    if (newParentId === departmentId) throw new ValidationError('a department cannot be its own parent');
    return this.db.withTenant(tenantId, async (c) => {
      const existing = await c.query('SELECT id, parent_id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, departmentId]);
      if (existing.rows.length === 0) throw new NotFoundException('department not found');
      if (body.parentId === undefined) {
        // An absent parentId leaves the parent as it was.
        const r = await c.query(
          `UPDATE departments SET name = $3 WHERE tenant_id = $1 AND id = $2 RETURNING id, name, parent_id`,
          [tenantId, departmentId, body.name],
        );
        const x = r.rows[0];
        return { id: x.id, name: x.name, parentId: x.parent_id ?? undefined };
      }
      if (newParentId !== null) {
        const parent = await c.query('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, newParentId]);
        if (parent.rows.length === 0) throw new ValidationError('parent department not found');
        // A department cannot be moved under one of its own descendants: that
        // turns the org tree into a loop and every tree walk would spin.
        const cycle = await c.query(
          `WITH RECURSIVE descendants AS (
             SELECT id FROM departments WHERE tenant_id = $1 AND parent_id = $2
             UNION ALL
             SELECT d.id FROM departments d JOIN descendants ds ON d.parent_id = ds.id WHERE d.tenant_id = $1
           )
           SELECT 1 AS found FROM descendants WHERE id = $3 LIMIT 1`,
          [tenantId, departmentId, newParentId],
        );
        if (cycle.rows.length > 0) throw new ValidationError('a department cannot be moved under its own descendant');
      }
      const r = await c.query(
        `UPDATE departments SET name = $3, parent_id = $4 WHERE tenant_id = $1 AND id = $2 RETURNING id, name, parent_id`,
        [tenantId, departmentId, body.name, newParentId],
      );
      const x = r.rows[0];
      return { id: x.id, name: x.name, parentId: x.parent_id ?? undefined };
    });
  }

  // Designations
  async listDesignations(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, name, is_supervisory, is_managerial FROM designations WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map((x: any) => ({ id: x.id, name: x.name, isSupervisory: x.is_supervisory, isManagerial: x.is_managerial }));
    });
  }
  async createDesignation(tenantId: string, body: any) {
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO designations (tenant_id, name, is_supervisory, is_managerial) VALUES ($1,$2,$3,$4) RETURNING id, name, is_supervisory, is_managerial`,
        [tenantId, body.name, !!body.isSupervisory, !!body.isManagerial],
      );
      const x = r.rows[0];
      return { id: x.id, name: x.name, isSupervisory: x.is_supervisory, isManagerial: x.is_managerial };
    });
  }
  async updateDesignation(tenantId: string, designationId: string, body: any) {
    if (!isUuid(designationId)) throw new ValidationError('id must be a uuid');
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE designations SET name = $3, is_supervisory = $4, is_managerial = $5
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, name, is_supervisory, is_managerial`,
        [tenantId, designationId, body.name, !!body.isSupervisory, !!body.isManagerial],
      );
      if (r.rows.length === 0) throw new NotFoundException('designation not found');
      const x = r.rows[0];
      return { id: x.id, name: x.name, isSupervisory: x.is_supervisory, isManagerial: x.is_managerial };
    });
  }

  // Shifts
  async listShifts(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, location_id, name, start_time, end_time, crosses_midnight, break_minutes, grace_minutes, half_day_minutes, full_day_minutes, ot_after_minutes, ot_enabled, weekly_offs FROM shifts WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map((x: any) => ({
        id: x.id, locationId: x.location_id ?? undefined, name: x.name, startTime: x.start_time, endTime: x.end_time,
        crossesMidnight: x.crosses_midnight, breakMinutes: x.break_minutes, graceMinutes: x.grace_minutes,
        halfDayMinutes: x.half_day_minutes, fullDayMinutes: x.full_day_minutes, otAfterMinutes: x.ot_after_minutes,
        otEnabled: x.ot_enabled, weeklyOffs: x.weekly_offs,
      }));
    });
  }
  async createShift(tenantId: string, body: any) {
    this.validateShift(body);
    assertSpreadsheetSafeText(body.code, 'code');
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO shifts (tenant_id, location_id, name, start_time, end_time, crosses_midnight, break_minutes, grace_minutes, half_day_minutes, full_day_minutes, ot_after_minutes, ot_enabled, weekly_offs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, location_id, name, start_time, end_time, crosses_midnight, break_minutes, grace_minutes, half_day_minutes, full_day_minutes, ot_after_minutes, ot_enabled, weekly_offs`,
        [tenantId, body.locationId ?? null, body.name, body.startTime, body.endTime, !!body.crossesMidnight,
          body.breakMinutes ?? 0, body.graceMinutes ?? 0, body.halfDayMinutes, body.fullDayMinutes,
          body.otAfterMinutes ?? 0, !!body.otEnabled, body.weeklyOffs ?? [0]],
      );
      const x = r.rows[0];
      return {
        id: x.id, locationId: x.location_id ?? undefined, name: x.name, startTime: x.start_time, endTime: x.end_time,
        crossesMidnight: x.crosses_midnight, breakMinutes: x.break_minutes, graceMinutes: x.grace_minutes,
        halfDayMinutes: x.half_day_minutes, fullDayMinutes: x.full_day_minutes, otAfterMinutes: x.ot_after_minutes,
        otEnabled: x.ot_enabled, weeklyOffs: x.weekly_offs,
      };
    });
  }
  async updateShift(tenantId: string, shiftId: string, body: any) {
    if (!isUuid(shiftId)) throw new ValidationError('id must be a uuid');
    this.validateShift(body);
    assertSpreadsheetSafeText(body.name, 'name');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE shifts
            SET location_id = $3, name = $4, start_time = $5, end_time = $6, crosses_midnight = $7,
                break_minutes = $8, grace_minutes = $9, half_day_minutes = $10, full_day_minutes = $11,
                ot_after_minutes = $12, ot_enabled = $13, weekly_offs = $14
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, location_id, name, start_time, end_time, crosses_midnight, break_minutes, grace_minutes,
                    half_day_minutes, full_day_minutes, ot_after_minutes, ot_enabled, weekly_offs`,
        [
          tenantId, shiftId, body.locationId ?? null, body.name, body.startTime, body.endTime, !!body.crossesMidnight,
          body.breakMinutes ?? 0, body.graceMinutes ?? 0, body.halfDayMinutes, body.fullDayMinutes,
          body.otAfterMinutes ?? 0, !!body.otEnabled, body.weeklyOffs ?? [0],
        ],
      );
      if (r.rows.length === 0) throw new NotFoundException('shift not found');
      const x = r.rows[0];
      return {
        id: x.id, locationId: x.location_id ?? undefined, name: x.name, startTime: x.start_time, endTime: x.end_time,
        crossesMidnight: x.crosses_midnight, breakMinutes: x.break_minutes, graceMinutes: x.grace_minutes,
        halfDayMinutes: x.half_day_minutes, fullDayMinutes: x.full_day_minutes, otAfterMinutes: x.ot_after_minutes,
        otEnabled: x.ot_enabled, weeklyOffs: x.weekly_offs,
      };
    });
  }

  private validateLegalEntity(body: any) {
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
    if (body.tan !== undefined && body.tan !== null) {
      if (typeof body.tan !== 'string') throw new ValidationError('tan must be a string or null');
      const cleaned = body.tan.trim().toUpperCase();
      if (cleaned.length > 0 && !isTan(cleaned)) {
        throw new ValidationError('tan must be 10 characters: 4 letters, 5 digits, 1 letter (e.g. PNEA12345C)');
      }
    }
  }
  private validateWorkLocation(body: any) {
    if (!body) throw new ValidationError('body required');
    if (!isUuid(body.entityId)) throw new ValidationError('entityId must be a uuid');
    if (typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    if (!isStateCode(body.stateCode)) throw new ValidationError('stateCode must be a two-letter code');
    if (body.localBody !== undefined && body.localBody !== null && typeof body.localBody !== 'string') throw new ValidationError('localBody must be a string');
  }
  private validateShift(body: any) {
    if (!body) throw new ValidationError('body required');
    if (typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    if (!isShiftTime(body.startTime)) throw new ValidationError('startTime must be HH:MM');
    if (!isShiftTime(body.endTime)) throw new ValidationError('endTime must be HH:MM');
    if (typeof body.halfDayMinutes !== 'number') throw new ValidationError('halfDayMinutes is required');
    if (typeof body.fullDayMinutes !== 'number') throw new ValidationError('fullDayMinutes is required');
    if (body.locationId !== undefined && body.locationId !== null && !isUuid(body.locationId)) throw new ValidationError('locationId must be a uuid');
  }
}

/** Read `address.lines` from the legal_entities jsonb column for API responses. */
function extractAddressLines(address: unknown): string[] {
  if (address && typeof address === 'object' && Array.isArray((address as { lines?: unknown }).lines)) {
    return (address as { lines: unknown[] }).lines
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Accept `addressLines: string[]` (primary API shape) or template-style
 * `address: { lines: string[] }`. Returns undefined when not supplied.
 */
function readAddressLinesInput(body: any): string[] | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const raw = body.addressLines !== undefined
    ? body.addressLines
    : (body.address && typeof body.address === 'object' && 'lines' in body.address ? (body.address as { lines?: unknown }).lines : undefined);
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) {
    throw new ValidationError('addressLines must be an array of strings');
  }
  const lines = raw.map((s: string) => s.trim()).filter(Boolean);
  if (lines.length > 10) throw new ValidationError('addressLines allows at most 10 lines');
  for (const line of lines) {
    if (line.length > 200) throw new ValidationError('each address line must be 200 characters or fewer');
    assertSpreadsheetSafeText(line, 'addressLines');
  }
  return lines;
}

function toLegalEntityDto(x: any) {
  return {
    id: x.id,
    name: x.name,
    gstin: x.gstin ?? undefined,
    pan: x.pan ?? undefined,
    tan: x.tan ?? undefined,
    pfCode: x.pf_code ?? undefined,
    esiCode: x.esic_code ?? undefined,
    addressLines: extractAddressLines(x.address),
  };
}