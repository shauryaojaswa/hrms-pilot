import { Inject, Injectable } from '@nestjs/common';
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { DatabaseService } from '../db/database.service.js';
import { ValidationError, isUuid } from '../common/validation.js';
import { isStateCode, isShiftTime } from './reference.validation.js';

@Injectable()
export class ReferenceService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  // Legal entities
  async listLegalEntities(tenantId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT id, name, gstin, pan, pf_code, esic_code FROM legal_entities WHERE tenant_id=$1 ORDER BY created_at', [tenantId]);
      return r.rows.map((x: any) => ({ id: x.id, name: x.name, gstin: x.gstin ?? undefined, pan: x.pan ?? undefined, pfCode: x.pf_code ?? undefined, esiCode: x.esic_code ?? undefined }));
    });
  }
  async createLegalEntity(tenantId: string, body: any) {
    this.validateLegalEntity(body);
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO legal_entities (tenant_id, name, gstin, pan, pf_code, esic_code) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, gstin, pan, pf_code, esic_code`,
        [tenantId, body.name, body.gstin ?? null, body.pan ?? null, body.pfCode ?? body.pf_code ?? null, body.esiCode ?? body.esi_code ?? null],
      );
      const x = r.rows[0];
      return { id: x.id, name: x.name, gstin: x.gstin ?? undefined, pan: x.pan ?? undefined, pfCode: x.pf_code ?? undefined, esiCode: x.esic_code ?? undefined };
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

  private validateLegalEntity(body: any) {
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) throw new ValidationError('name is required');
    assertSpreadsheetSafeText(body.name, 'name');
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