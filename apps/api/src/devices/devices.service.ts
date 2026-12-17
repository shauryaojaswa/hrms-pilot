import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { buildSheet, type Punch, type ShiftDef } from '../../../../packages/attendance-sheet/src/index.js';

const DEFAULT_SHIFT: ShiftDef = {
  code: 'GEN',
  startTime: '09:00',
  endTime: '18:00',
  breakMinutes: 60,
  fullDayMinutes: 480,
  halfDayMinutes: 240,
  otEligible: true,
  otRoundingMinutes: 30,
  maxOtMinutesPerDay: 240,
  dayBoundaryHour: 4,
};

const FUTURE_TOLERANCE_MS = 15 * 60 * 1000;
const PAST_TOLERANCE_MS = 90 * 24 * 60 * 60 * 1000;

@Injectable()
export class DevicesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private hashCredential(plain: string): string {
    return createHash('sha256').update(plain, 'utf8').digest('hex');
  }

  async register(context: TenantContext, body: any): Promise<unknown> {
    const name = String(body?.name ?? body?.label ?? '').trim();
    if (!name) throw new BadRequestException('name is required');
    const locationId = body?.locationId ?? body?.location_id;
    if (!locationId) throw new BadRequestException('locationId is required');
    const make = body?.make ? String(body.make) : null;
    const model = body?.model ? String(body.model) : null;
    const offset = Number.isFinite(Number(body?.timeOffsetMinutes ?? body?.time_offset_minutes))
      ? Number(body?.timeOffsetMinutes ?? body?.time_offset_minutes)
      : 330;
    const serial = body?.serialNumber ?? body?.serial_number ?? `DEV-${randomBytes(4).toString('hex')}`;
    const plain = randomBytes(24).toString('hex');
    const hash = this.hashCredential(plain);

    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `INSERT INTO biometric_devices
           (tenant_id, location_id, serial_number, label, make, model, comm_key_hash, credential_hash, time_offset_minutes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, tenant_id, location_id, serial_number, label, make, model, time_offset_minutes, created_at`,
        [context.tenantId, locationId, serial, name, make, model, hash, hash, offset],
      );
      const device = rows[0];
      return { device, credential: plain };
    });
  }

  async list(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT id, location_id, serial_number, label, make, model, time_offset_minutes, last_seen_at, revoked_at, created_at
           FROM biometric_devices ORDER BY created_at DESC`,
      );
      return rows;
    });
  }

  async revoke(context: TenantContext, id: string): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE biometric_devices SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`,
        [id],
      );
      if (!rowCount) throw new NotFoundException('device not found or already revoked');
      return { id, revoked: true };
    });
  }

  /**
   * The ingestion path.
   *
   * A device authenticates with its credential ✗ - that is the whole point of
   * it ✗. An OPERATOR uploading the device's CSV export does not have the
   * credential ✗ (and must not ✗: it is a secret ✗), and is authenticated by
   * the tenant guard and the hr.write role instead ✗. Both paths go through
   * the same rules ✗: the batch is idempotent ✗, a punch is deduped ✗, a
   * clock-skewed punch is refused ✗ and the local time is converted ✗.
   */
  async ingest(
    context: TenantContext,
    body: any,
    options: { requireCredential?: boolean } = {},
  ): Promise<unknown> {
    const requireCredential = options.requireCredential !== false;
    const deviceId = body?.deviceId ?? body?.device_id;
    const credential = body?.credential ?? (context as any)?.credential;
    // credential may come via header; controller passes it in body._credential
    const cred = credential ?? body?._credential;
    const batchId = String(body?.batchId ?? body?.batch_id ?? randomBytes(8).toString('hex'));
    const punches = Array.isArray(body?.punches) ? body.punches : [];
    if (!deviceId) throw new BadRequestException('deviceId is required');
    if (requireCredential && !cred) throw new BadRequestException('credential is required');
    if (punches.length === 0) throw new BadRequestException('punches must be non-empty');

    const batchHash = createHash('sha256').update(JSON.stringify(punches)).digest('hex');

    return this.db.withTenant(context.tenantId, async (client) => {
      // authenticate device
      const { rows: devRows } = await client.query<any>(
        `SELECT id, time_offset_minutes, revoked_at, credential_hash FROM biometric_devices WHERE id = $1`,
        [deviceId],
      );
      if (devRows.length === 0) throw new ForbiddenException('device not registered');
      const device = devRows[0];
      if (device.revoked_at) throw new ForbiddenException('device revoked');
      if (requireCredential && device.credential_hash !== this.hashCredential(String(cred))) {
        throw new ForbiddenException('invalid device credential');
      }

      // idempotency: same batch id
      const { rows: batchRows } = await client.query<any>(
        `SELECT id FROM device_ingestion_batches WHERE tenant_id = $1 AND device_id = $2 AND batch_id = $3`,
        [context.tenantId, deviceId, batchId],
      );
      if (batchRows.length > 0) {
        return { batchId, idempotent: true, inserted: 0, deduped: 0, rejected: 0, errors: [] };
      }

      // insert batch
      await client.query(
        `INSERT INTO device_ingestion_batches (tenant_id, device_id, batch_id, batch_hash, punch_count)
         VALUES ($1,$2,$3,$4,$5)`,
        [context.tenantId, deviceId, batchId, batchHash, punches.length],
      );

      const offsetMin = Number(device.time_offset_minutes ?? 330);
      const now = Date.now();
      let inserted = 0;
      let deduped = 0;
      const rejected: { index: number; reason: string }[] = [];
      const affected = new Map<string, Set<string>>(); // employeeId -> dates

      for (let i = 0; i < punches.length; i++) {
        const p = punches[i];
        const employeeCode = String(p?.employeeCode ?? p?.employee_code ?? '').trim();
        const timestamp = String(p?.timestamp ?? p?.occurred_at ?? '').trim();
        const punchType = String(p?.punchType ?? p?.punch_type ?? 'AUTO').toUpperCase();
        const rawPayload = p?.rawPayload ?? p?.raw_payload ?? p ?? {};

        // resolve employee
        const { rows: empRows } = await client.query<any>(
          `SELECT id FROM employees WHERE employee_code = $1`,
          [employeeCode],
        );
        if (empRows.length === 0) {
          rejected.push({ index: i, reason: 'UNKNOWN_EMPLOYEE' });
          continue;
        }
        const employeeId = empRows[0].id;

        // parse local timestamp
        const msLocal = parseLocalMs(timestamp);
        if (msLocal === null) {
          rejected.push({ index: i, reason: 'INVALID_TIMESTAMP' });
          continue;
        }
        const instantMs = msLocal - offsetMin * 60 * 1000;
        const instant = new Date(instantMs);
        if (instantMs > now + FUTURE_TOLERANCE_MS) {
          rejected.push({ index: i, reason: 'CLOCK_FUTURE' });
          continue;
        }
        if (instantMs < now - PAST_TOLERANCE_MS) {
          rejected.push({ index: i, reason: 'CLOCK_TOO_OLD' });
          continue;
        }
        const year = instant.getUTCFullYear();
        if (year < 2020 || year > 2100) {
          rejected.push({ index: i, reason: 'CLOCK_IMPLAUSIBLE' });
          continue;
        }

        // replay protection: locked day
        const dayDate = instantToWallDate(instantMs, 330); // employee zone India +5:30
        const { rows: lockRows } = await client.query<any>(
          `SELECT locked_at FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date=$3`,
          [context.tenantId, employeeId, dayDate],
        );
        if (lockRows.length > 0 && lockRows[0].locked_at) {
          rejected.push({ index: i, reason: 'REPLAY_LOCKED' });
          continue;
        }

        const devicePunchId = String(p?.devicePunchId ?? p?.device_punch_id ?? createHash('sha256').update(`${employeeCode}|${timestamp}|${punchType}`).digest('hex'));

        const { rowCount } = await client.query(
          `INSERT INTO attendance_punches
             (tenant_id, employee_id, device_id, device_punch_id, punch_type, occurred_at, source, flags, device_timestamp, raw_payload, raw_retention_until)
           VALUES ($1,$2,$3,$4,$5,$6,'BIOMETRIC',$7,$8,$9::jsonb, now() + ($10 || ' days')::interval)
           ON CONFLICT (tenant_id, employee_id, device_punch_id) DO NOTHING`,
          [context.tenantId, employeeId, deviceId, devicePunchId, punchType, instant.toISOString(),
            JSON.stringify({ raw: rawPayload }), timestamp, JSON.stringify(rawPayload), '90'],
        );
        if ((rowCount ?? 0) > 0) {
          inserted++;
          if (!affected.has(employeeId)) affected.set(employeeId, new Set());
          affected.get(employeeId)!.add(dayDate);
        } else {
          deduped++;
        }
      }

      await client.query(`UPDATE biometric_devices SET last_seen_at = now() WHERE id = $1`, [deviceId]);

      // rebuild day sheet for affected employees
      for (const [employeeId, dates] of affected) {
        await this.rebuildDays(client, context.tenantId, employeeId, dates);
      }

      return { batchId, idempotent: false, inserted, deduped, rejected: rejected.length, errors: rejected };
    });
  }

  private async rebuildDays(client: any, tenantId: string, employeeId: string, dates: Set<string>) {
    if (dates.size === 0) return;
    const sorted = [...dates].sort();
    const periodStart = sorted[0]!;
    const periodEnd = sorted[sorted.length - 1]!;
    // fetch employee code
    const { rows: empRows } = await client.query(`SELECT employee_code FROM employees WHERE id = $1`, [employeeId]);
    const employeeCode = (empRows[0] as any)?.employee_code ?? '';
    // fetch punches in range
    const { rows: punchRows } = await client.query(
      `SELECT device_timestamp, occurred_at FROM attendance_punches WHERE tenant_id=$1 AND employee_id=$2 AND occurred_at >= $3::timestamptz AND occurred_at <= ($4::date + interval '1 day')`,
      [tenantId, employeeId, periodStart, periodEnd],
    );
    // normalize timestamp to naive local wall clock string in employee zone (+5:30)
    const normPunches: Punch[] = punchRows.map((r: any) => {
      const raw = r.device_timestamp ? String(r.device_timestamp) : null;
      if (raw) return { employeeCode, timestamp: raw };
      const d = new Date(r.occurred_at);
      const local = new Date(d.getTime() + 330 * 60 * 1000);
      const ts = local.toISOString().slice(0, 16);
      return { employeeCode, timestamp: ts };
    });
    const calendar: any[] = [];
    const sheet = buildSheet({
      punches: normPunches,
      shifts: {},
      defaultShift: DEFAULT_SHIFT,
      employeeCodes: [employeeCode],
      calendar,
      periodStart,
      periodEnd,
    });
    for (const row of sheet) {
      if (row.employeeCode !== employeeCode) continue;
      await client.query(
        `INSERT INTO attendance_days
           (tenant_id, employee_id, day_date, status, first_in_at, last_out_at, worked_minutes, ot_minutes, computed_version, computed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'device',now())
         ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE SET
           status = EXCLUDED.status,
           first_in_at = EXCLUDED.first_in_at,
           last_out_at = EXCLUDED.last_out_at,
           worked_minutes = EXCLUDED.worked_minutes,
           ot_minutes = EXCLUDED.ot_minutes,
           computed_version = 'device',
           computed_at = now()
         WHERE attendance_days.locked_at IS NULL`,
        [tenantId, employeeId, row.date, row.status, row.firstIn, row.lastOut, row.workedMinutes, row.otMinutes],
      );
    }
  }

  async ingestCsv(context: TenantContext, body: any): Promise<unknown> {
    const csv = String(body?.csv ?? '');
    if (!csv.trim()) throw new BadRequestException('csv is required');
    // parse simple punches: expect columns employee_code,timestamp,punch_type
    const lines = csv.trim().split(/\r?\n/);
    const headers = (lines[0] ?? '').split(',').map((h) => h.trim().toLowerCase());
    const idxCode = headers.findIndex((h) => h.includes('employee'));
    const idxTs = headers.findIndex((h) => h.includes('timestamp') || h === 'date' || h.includes('time'));
    const idxType = headers.findIndex((h) => h.includes('type') || h.includes('direction'));
    const punches: any[] = [];
    for (let i = 1; i < lines.length; i++) {
      if (!(lines[i] ?? '').trim()) continue;
      const cols = (lines[i] ?? '').split(',').map((c) => c.trim());
      punches.push({
        employeeCode: cols[idxCode] ?? '',
        timestamp: cols[idxTs] ?? '',
        punchType: idxType >= 0 ? (cols[idxType] ?? 'AUTO') : 'AUTO',
        rawPayload: { csvLine: i + 1 },
      });
    }
    // The operator's path: authenticated by the tenant guard and hr.write, not by
    // the device's secret - which the operator has no reason to hold.
    return this.ingest(
      context,
      {
        deviceId: body?.deviceId ?? body?.device_id,
        credential: body?.credential,
        batchId: body?.batchId ?? body?.batch_id,
        punches,
        _credential: body?.credential,
      },
      { requireCredential: false },
    );
  }

  async monitoring(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows: devRows } = await client.query<any>(
        `SELECT id, label, last_seen_at, revoked_at FROM biometric_devices ORDER BY created_at`,
      );
      const { rows: punchCount } = await client.query<any>(
        `SELECT count(*)::int AS n FROM attendance_punches WHERE occurred_at::date = (now() AT TIME ZONE 'Asia/Kolkata')::date`,
      );
      const quiet = devRows.filter((d: any) => !d.last_seen_at || (Date.now() - new Date(d.last_seen_at).getTime()) > 24 * 60 * 60 * 1000);
      return { punchesToday: punchCount[0]?.n ?? 0, devices: devRows, quietDevices: quiet };
    });
  }
}

function parseLocalMs(timestamp: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timestamp.trim());
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
}

function instantToWallDate(instantMs: number, offsetMin: number): string {
  const local = new Date(instantMs + offsetMin * 60 * 1000);
  return local.toISOString().slice(0, 10);
}
