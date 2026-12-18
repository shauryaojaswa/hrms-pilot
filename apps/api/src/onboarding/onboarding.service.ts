import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { AdminService } from '../admin/admin.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const ROOT_KEYS = new Set([
  'name',
  'legalEntities',
  'workLocations',
  'departments',
  'designations',
  'salaryStructures',
  'leaveTypes',
  'shifts',
  'holidays',
  'statutoryRegistrations',
  'users',
  'featureFlags',
]);

const ENTITY_KEYS = new Set(['name','gstin','pan','pfCode','esicCode','esiCode','address']);
const LOCATION_KEYS = new Set(['entityName','entityId','name','stateCode','localBody','statutory']);
const DEPT_KEYS = new Set(['name','parentName']);
const DESIG_KEYS = new Set(['name','isSupervisory','isManagerial']);
const STRUCT_KEYS = new Set(['name','status','components']);
const COMP_KEYS = new Set(['code','label','kind','formula','dependsOn','roundPolicy','statutoryFlags','seq']);
const LEAVE_KEYS = new Set(['code','name','isPaid','annualQuota','carryForward','leaveKind','accrualFrequency','maxCarryForwardDays','encashable','maxConsecutiveDays','minServiceDays','allowBeforeJoin']);
const SHIFT_KEYS = new Set(['locationName','locationId','name','startTime','endTime','crossesMidnight','breakMinutes','graceMinutes','halfDayMinutes','fullDayMinutes','otAfterMinutes','otEnabled','weeklyOffs']);
const HOLIDAY_KEYS = new Set(['locationName','locationId','date','name','kind']);
const REG_KEYS = new Set(['entityName','entityId','type','number']);
const USER_KEYS = new Set(['userId','email','fullName','roles','employeeId','entityId']);

export interface ReconciliationCounts {
  created: Record<string, number>;
  skipped: Record<string, number>;
  refused: number;
  errors: Array<{ item: string; message: string; hint: string }>;
}

function checkKeys(obj: any, allowed: Set<string>, path: string, errors: ReconciliationCounts['errors']): string[] {
  const unknown: string[] = [];
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) {
        unknown.push(k);
        errors.push({ item: `${path}.${k}`, message: `unknown key "${k}"`, hint: 'remove it or rename to a supported field' });
      }
    }
  }
  return unknown;
}

@Injectable()
export class OnboardingService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(AdminService) private readonly admin: AdminService,
  ) {}

  private async requireAdmin(context: TenantContext): Promise<void> {
    if (!context.roles.includes('hr.write')) {
      throw new ForbiddenException('Missing role(s): hr.write');
    }
    if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
      throw new ForbiddenException('Tenant administration requires an unrestricted scope');
    }
  }

  async listTemplates(context: TenantContext): Promise<any[]> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query(`SELECT id, name, created_at, updated_at FROM onboarding_templates WHERE tenant_id=$1 ORDER BY created_at`, [context.tenantId]);
      return rows;
    });
  }

  async getTemplate(context: TenantContext, id: string): Promise<any> {
    await this.requireAdmin(context);
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query(`SELECT id, name, template, created_at, updated_at FROM onboarding_templates WHERE tenant_id=$1 AND id=$2`, [context.tenantId, id]);
      if (!rows[0]) throw new NotFoundException('template not found');
      return rows[0];
    });
  }

  async saveTemplate(context: TenantContext, body: any): Promise<any> {
    await this.requireAdmin(context);
    const template = body?.template ?? body;
    if (!template || typeof template !== 'object' || Array.isArray(template)) {
      throw new BadRequestException('template must be an object');
    }
    // strict unknown key check on save -> 400
    const errs: any[] = [];
    checkKeys(template, ROOT_KEYS, 'template', errs);
    // nested strict checks
    this.strictNested(template, errs);
    if (errs.length) throw new BadRequestException(errs.map((e) => e.message).join('; '));
    const name = String(template.name ?? body?.name ?? '').trim();
    if (!name) throw new BadRequestException('template name is required');

    return this.db.withTenant(context.tenantId, async (client) => {
      const before = await client.query(`SELECT id, name FROM onboarding_templates WHERE tenant_id=$1 AND name=$2`, [context.tenantId, name]);
      const { rows } = await client.query(
        `INSERT INTO onboarding_templates (tenant_id, name, template, created_by)
         VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (tenant_id, name) DO UPDATE SET template=EXCLUDED.template, updated_at=now()
         RETURNING id, name, created_at, updated_at`,
        [context.tenantId, name, JSON.stringify(template), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.template.save',
        entity: 'onboarding_template',
        entityId: rows[0].id,
        before: before.rows[0] ?? null,
        after: { id: rows[0].id, name },
      });
      return rows[0];
    });
  }

  private strictNested(template: any, errs: any[]): void {
    const chk = (arr: any, allowed: Set<string>, path: string) => {
      if (!Array.isArray(arr)) return;
      arr.forEach((it, i) => {
        if (it && typeof it === 'object' && !Array.isArray(it)) checkKeys(it, allowed, `${path}[${i}]`, errs);
      });
    };
    chk(template.legalEntities, ENTITY_KEYS, 'legalEntities');
    chk(template.workLocations, LOCATION_KEYS, 'workLocations');
    chk(template.departments, DEPT_KEYS, 'departments');
    chk(template.designations, DESIG_KEYS, 'designations');
    chk(template.salaryStructures, STRUCT_KEYS, 'salaryStructures');
    if (Array.isArray(template.salaryStructures)) {
      template.salaryStructures.forEach((s: any, i: number) => {
        if (s && Array.isArray(s.components)) {
          s.components.forEach((c: any, j: number) => {
            if (c && typeof c === 'object') checkKeys(c, COMP_KEYS, `salaryStructures[${i}].components[${j}]`, errs);
          });
        }
      });
    }
    chk(template.leaveTypes, LEAVE_KEYS, 'leaveTypes');
    chk(template.shifts, SHIFT_KEYS, 'shifts');
    chk(template.holidays, HOLIDAY_KEYS, 'holidays');
    chk(template.statutoryRegistrations, REG_KEYS, 'statutoryRegistrations');
    chk(template.users, USER_KEYS, 'users');
  }

  async applyTemplate(context: TenantContext, body: any): Promise<ReconciliationCounts> {
    await this.requireAdmin(context);
    let template: any;
    if (body?.templateId) {
      const t = await this.getTemplate(context, String(body.templateId));
      template = t.template;
    } else if (body?.template) {
      template = body.template;
    } else {
      template = body;
    }
    if (!template || typeof template !== 'object' || Array.isArray(template)) {
      throw new BadRequestException('template must be an object');
    }

    const counts: ReconciliationCounts = {
      created: { legalEntities: 0, workLocations: 0, departments: 0, designations: 0, salaryStructures: 0, leaveTypes: 0, shifts: 0, holidays: 0, statutoryRegistrations: 0, users: 0, featureFlags: 0 },
      skipped: { legalEntities: 0, workLocations: 0, departments: 0, designations: 0, salaryStructures: 0, leaveTypes: 0, shifts: 0, holidays: 0, statutoryRegistrations: 0, users: 0, featureFlags: 0 },
      refused: 0,
      errors: [],
    };
    const c: any = counts;

    // unknown keys -> refused, but continue processing known keys
    checkKeys(template, ROOT_KEYS, 'template', counts.errors);
    // count unknown root keys as refused
    const unknownRoot = Object.keys(template).filter((k) => !ROOT_KEYS.has(k));
    counts.refused += unknownRoot.length;
    this.strictNested(template, counts.errors);
    // per-item unknown keys counted in errors; refused computed at end
    // We'll adjust refused after processing? Simpler: count all errors that are unknown-key as refused already via counts.errors length? Let's count refused = errors.length at end? But row errors for bad items also refused. So refused = errors.length. We'll set counts.refused = counts.errors.length at end. But we also increment for bad items. To avoid double, we won't increment manually; instead refused = errors.length final. Let's do that: remove manual refused increments, set at end.

    await this.db.withTenant(context.tenantId, async (client) => {
      // helper to find entity id by name
      const entityIdByName = new Map<string, string>();
      // load existing
      const loadEntities = async () => {
        const { rows } = await client.query(`SELECT id, name FROM legal_entities WHERE tenant_id=$1`, [context.tenantId]);
        for (const r of rows) entityIdByName.set(String(r.name), r.id);
      };
      await loadEntities();

      const locationIdByName = new Map<string, string>();
      const loadLocations = async () => {
        const { rows } = await client.query(`SELECT id, name FROM work_locations WHERE tenant_id=$1`, [context.tenantId]);
        for (const r of rows) locationIdByName.set(String(r.name), r.id);
      };
      await loadLocations();

      // legal entities
      for (const e of (Array.isArray(template.legalEntities) ? template.legalEntities : [])) {
        const name = String(e?.name ?? '').trim();
        if (!name) { counts.errors.push({ item: 'legalEntity', message: 'missing name', hint: 'provide name' }); continue; }
        if (entityIdByName.has(name)) { c.skipped.legalEntities++; continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          const { rows } = await client.query(
            `INSERT INTO legal_entities (tenant_id, name, gstin, pan, pf_code, esic_code, esi_code, address)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id`,
            [context.tenantId, name, e.gstin ?? null, e.pan ?? null, e.pfCode ?? null, e.esicCode ?? null, e.esiCode ?? null, JSON.stringify(e.address ?? {})],
          );
          entityIdByName.set(name, rows[0].id);
          c.created.legalEntities++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `legalEntity "${name}"`, message: err.message, hint: 'fix the item and re-apply' });
        }
      }

      // statutory registrations: update entity codes
      for (const r of (Array.isArray(template.statutoryRegistrations) ? template.statutoryRegistrations : [])) {
        const entityName = String(r?.entityName ?? '').trim();
        const type = String(r?.type ?? '').toUpperCase();
        const number = String(r?.number ?? '').trim();
        const eid = entityIdByName.get(entityName);
        if (!eid) { counts.errors.push({ item: `statutoryRegistration ${entityName}/${type}`, message: 'entity not found', hint: 'create the entity first' }); continue; }
        if (!number) { counts.errors.push({ item: `statutoryRegistration ${entityName}/${type}`, message: 'missing number', hint: 'provide number' }); continue; }
        const colMap: Record<string,string> = { PF: 'pf_code', ESI: 'esic_code', ESIC: 'esic_code', PAN: 'pan', GSTIN: 'gstin', ESI_CODE: 'esi_code' };
        const col = colMap[type];
        if (!col) { counts.errors.push({ item: `statutoryRegistration ${entityName}/${type}`, message: `unknown registration type "${type}"`, hint: 'use PF, ESI, PAN, GSTIN' }); continue; }
        // check if already set -> skipped
        const existing = await client.query(`SELECT ${col} FROM legal_entities WHERE tenant_id=$1 AND id=$2`, [context.tenantId, eid]);
        if (existing.rows[0]?.[col]) { c.skipped.statutoryRegistrations++; continue; }
        await client.query(`UPDATE legal_entities SET ${col}=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [context.tenantId, eid, number]);
        c.created.statutoryRegistrations++;
      }

      // work locations
      for (const l of (Array.isArray(template.workLocations) ? template.workLocations : [])) {
        const name = String(l?.name ?? '').trim();
        if (!name) { counts.errors.push({ item: 'workLocation', message: 'missing name', hint: 'provide name' }); continue; }
        if (locationIdByName.has(name)) { c.skipped.workLocations++; continue; }
        let eid: string | undefined;
        if (l.entityId) eid = String(l.entityId);
        else if (l.entityName) eid = entityIdByName.get(String(l.entityName));
        if (!eid) {
          // default to first entity
          const first = entityIdByName.values().next().value;
          eid = first;
        }
        if (!eid) { counts.errors.push({ item: `workLocation "${name}"`, message: 'no legal entity available', hint: 'create a legal entity first' }); continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          const { rows } = await client.query(
            `INSERT INTO work_locations (tenant_id, entity_id, name, state_code, local_body, statutory, address)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) RETURNING id`,
            [context.tenantId, eid, name, String(l.stateCode ?? 'MH'), l.localBody ?? null, JSON.stringify(l.statutory ?? {}), JSON.stringify({})],
          );
          locationIdByName.set(name, rows[0].id);
          c.created.workLocations++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `workLocation "${name}"`, message: err.message, hint: 'fix the item and re-apply' });
        }
      }

      // departments
      for (const d of (Array.isArray(template.departments) ? template.departments : [])) {
        const name = String(d?.name ?? '').trim();
        if (!name) continue;
        const ex = await client.query(`SELECT id FROM departments WHERE tenant_id=$1 AND name=$2`, [context.tenantId, name]);
        if (ex.rows[0]) { c.skipped.departments++; continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          await client.query(`INSERT INTO departments (tenant_id, name) VALUES ($1,$2)`, [context.tenantId, name]);
          c.created.departments++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `department "${name}"`, message: err.message, hint: 'fix and re-apply' });
        }
      }

      // designations
      for (const d of (Array.isArray(template.designations) ? template.designations : [])) {
        const name = String(d?.name ?? '').trim();
        if (!name) continue;
        const ex = await client.query(`SELECT id FROM designations WHERE tenant_id=$1 AND name=$2`, [context.tenantId, name]);
        if (ex.rows[0]) { c.skipped.designations++; continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          await client.query(`INSERT INTO designations (tenant_id, name, is_supervisory, is_managerial) VALUES ($1,$2,$3,$4)`,
            [context.tenantId, name, !!d.isSupervisory, !!d.isManagerial]);
          c.created.designations++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `designation "${name}"`, message: err.message, hint: 'fix and re-apply' });
        }
      }

      // salary structures
      for (const s of (Array.isArray(template.salaryStructures) ? template.salaryStructures : [])) {
        const name = String(s?.name ?? '').trim();
        if (!name) continue;
        const ex = await client.query(`SELECT id FROM salary_structures WHERE tenant_id=$1 AND name=$2`, [context.tenantId, name]);
        let sid: string;
        if (ex.rows[0]) { sid = ex.rows[0].id; c.skipped.salaryStructures++; }
        else {
          try {
          await client.query('SAVEPOINT item_sp');
            const ins = await client.query(`INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1,$2,$3) RETURNING id`,
              [context.tenantId, name, String(s.status ?? 'PUBLISHED')]);
            sid = ins.rows[0].id;
            c.created.salaryStructures++;
          } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
            counts.errors.push({ item: `salaryStructure "${name}"`, message: err.message, hint: 'fix and re-apply' });
            continue;
          }
        }
        // components: insert if not exists
        if (Array.isArray(s.components)) {
          for (const c of s.components) {
            const code = String(c?.code ?? '').trim();
            if (!code) continue;
            const cex = await client.query(`SELECT id FROM structure_components WHERE tenant_id=$1 AND structure_id=$2 AND code=$3`, [context.tenantId, sid, code]);
            if (cex.rows[0]) continue;
            try {
          await client.query('SAVEPOINT item_sp');
              await client.query(
                `INSERT INTO structure_components (tenant_id, structure_id, code, label, kind, formula, depends_on, round_policy, statutory_flags, seq)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
                [context.tenantId, sid, code, String(c.label ?? code), String(c.kind ?? 'EARNING'), c.formula ?? '', c.dependsOn ?? [], c.roundPolicy ?? 'PAISE_EXACT', JSON.stringify(c.statutoryFlags ?? {}), c.seq ?? 0],
              );
            } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
              counts.errors.push({ item: `component "${code}"`, message: err.message, hint: 'fix and re-apply' });
            }
          }
        }
      }

      // leave types
      for (const lt of (Array.isArray(template.leaveTypes) ? template.leaveTypes : [])) {
        const code = String(lt?.code ?? '').trim();
        const name = String(lt?.name ?? code).trim();
        if (!code) continue;
        const ex = await client.query(`SELECT id FROM leave_types WHERE tenant_id=$1 AND code=$2`, [context.tenantId, code]);
        if (ex.rows[0]) { c.skipped.leaveTypes++; continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          await client.query(
            `INSERT INTO leave_types (tenant_id, code, name, is_paid, annual_quota, carry_forward, leave_kind, accrual_frequency, max_carry_forward_days, encashable, max_consecutive_days, min_service_days, allow_before_join)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [context.tenantId, code, name, lt.isPaid !== false, Number(lt.annualQuota ?? 0), !!lt.carryForward, lt.leaveKind ?? 'CASUAL', lt.accrualFrequency ?? 'YEARLY', lt.maxCarryForwardDays ?? 0, !!lt.encashable, lt.maxConsecutiveDays ?? null, lt.minServiceDays ?? 0, !!lt.allowBeforeJoin],
          );
          c.created.leaveTypes++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `leaveType "${code}"`, message: err.message, hint: 'fix and re-apply' });
        }
      }

      // shifts
      for (const sh of (Array.isArray(template.shifts) ? template.shifts : [])) {
        const name = String(sh?.name ?? '').trim();
        if (!name) continue;
        const ex = await client.query(`SELECT id FROM shifts WHERE tenant_id=$1 AND name=$2`, [context.tenantId, name]);
        if (ex.rows[0]) { c.skipped.shifts++; continue; }
        let locId: string | undefined;
        if (sh.locationId) locId = String(sh.locationId);
        else if (sh.locationName) locId = locationIdByName.get(String(sh.locationName));
        if (!locId) locId = locationIdByName.values().next().value;
        if (!locId) { counts.errors.push({ item: `shift "${name}"`, message: 'no location available', hint: 'create a work location first' }); continue; }
        const dayMap: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
        const weeklyOffs = Array.isArray(sh.weeklyOffs)
          ? sh.weeklyOffs.map((d: any) => (typeof d === 'number' ? d : (dayMap[String(d).toUpperCase()] ?? 0)))
          : [6, 0];
        try {
          await client.query('SAVEPOINT item_sp');
          await client.query(
            `INSERT INTO shifts (tenant_id, location_id, name, start_time, end_time, crosses_midnight, break_minutes, grace_minutes, half_day_minutes, full_day_minutes, ot_after_minutes, ot_enabled, weekly_offs)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [context.tenantId, locId, name, String(sh.startTime ?? '09:00'), String(sh.endTime ?? '18:00'), !!sh.crossesMidnight, sh.breakMinutes ?? 0, sh.graceMinutes ?? 0, sh.halfDayMinutes ?? 0, sh.fullDayMinutes ?? 0, sh.otAfterMinutes ?? 0, sh.otEnabled !== false, weeklyOffs],
          );
          c.created.shifts++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `shift "${name}"`, message: err.message, hint: 'fix and re-apply' });
        }
      }

      // holidays
      for (const h of (Array.isArray(template.holidays) ? template.holidays : [])) {
        const name = String(h?.name ?? '').trim();
        const date = String(h?.date ?? '').trim();
        if (!name || !date) continue;
        let locId: string | undefined;
        if (h.locationId) locId = String(h.locationId);
        else if (h.locationName) locId = locationIdByName.get(String(h.locationName));
        if (!locId) locId = locationIdByName.values().next().value;
        if (!locId) continue;
        const ex = await client.query(`SELECT id FROM holidays WHERE tenant_id=$1 AND location_id=$2 AND holiday_date=$3 AND name=$4`, [context.tenantId, locId, date, name]);
        if (ex.rows[0]) { c.skipped.holidays++; continue; }
        try {
          await client.query('SAVEPOINT item_sp');
          await client.query(
            `INSERT INTO holidays (tenant_id, location_id, holiday_date, name, kind) VALUES ($1,$2,$3,$4,$5)`,
            [context.tenantId, locId, date, name, h.kind ?? 'PUBLIC'],
          );
          c.created.holidays++;
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT item_sp').catch(() => {});
          counts.errors.push({ item: `holiday "${name}"`, message: err.message, hint: 'fix and re-apply' });
        }
      }

      // audit
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'onboarding.template.apply',
        entity: 'tenant',
        entityId: context.tenantId,
        before: null,
        after: { counts },
      });
    });

    // users via admin module (outside transaction: admin service manages its own)
    for (const u of (Array.isArray(template.users) ? template.users : [])) {
      const userId = String(u?.userId ?? '').trim();
      if (!userId) continue;
      try {
        const existing = await this.db.withTenant(context.tenantId, async (client) => {
          const r = await client.query(`SELECT id FROM users WHERE tenant_id=$1 AND id=$2`, [context.tenantId, userId]);
          return r.rows[0];
        });
        if (existing) {
          await this.admin.patchUser(context, userId, { roles: u.roles ?? [], employeeId: u.employeeId ?? null, entityId: u.entityId ?? null });
          c.skipped.users++;
        } else {
          await this.admin.bindUser(context, {
            userId,
            email: u.email,
            fullName: u.fullName,
            roles: u.roles ?? [],
            employeeId: u.employeeId ?? null,
            entityId: u.entityId ?? null,
          });
          c.created.users++;
        }
      } catch (err: any) {
        counts.errors.push({ item: `user "${userId}"`, message: err.message, hint: 'fix and re-apply' });
      }
    }

    // feature flags via admin (outside transaction: admin service manages its own)
    if (template.featureFlags && typeof template.featureFlags === 'object') {
      try {
        const before = await this.admin.getFeatureFlags(context);
        const incoming = template.featureFlags;
        const same = Object.keys(incoming).every((k) => before[k] === incoming[k]);
        if (same && Object.keys(incoming).length > 0) {
          c.skipped.featureFlags++;
        } else {
          await this.admin.patchFeatureFlags(context, { flags: incoming });
          c.created.featureFlags++;
        }
      } catch (err: any) {
        counts.errors.push({ item: 'featureFlags', message: err.message, hint: 'fix and re-apply' });
      }
    }

    counts.refused = counts.errors.length;
    return counts;
  }
}


