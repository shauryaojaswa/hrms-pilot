import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

export interface ImportRequest {
  runId: string;
  fileName?: string;
  csv: string;
}

export interface ClassifyRequest {
  classification: 'DATA' | 'RULE' | 'BUG';
  note: string;
}

interface ParsedIncumbent {
  fileName: string;
  sha256: string;
  rows: Map<string, { gross: bigint; net: bigint; components: Map<string, bigint> }>;
}

function parsePaiseInteger(value: string): bigint {
  const v = value.trim();
  if (!/^-?\d+$/.test(v)) throw new BadRequestException(`amount is not an integer paise string: ${value}`);
  return BigInt(v);
}

function parseRupees(value: string): bigint {
  const v = value.trim();
  // exact decimal -> paise
  if (!/^-?\d+(\.\d{1,2})?$/.test(v)) {
    throw new BadRequestException(`amount is not a valid rupee number: ${value}`);
  }
  const neg = v.startsWith('-');
  const body = neg ? v.slice(1) : v;
  const [intPart = '0', fracPart = ''] = body.split('.');
  const frac = (fracPart + '00').slice(0, 2);
  const paise = BigInt(intPart) * 100n + BigInt(frac || '0');
  return neg ? -paise : paise;
}

function parseAmount(value: string, rupees: boolean): bigint {
  return rupees ? parseRupees(value) : parsePaiseInteger(value);
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function parseCsv(csv: string): { header: string[]; records: string[][] } {
  const lines = csv.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new BadRequestException('empty CSV');
  const header = splitCsvLine(lines[0]!);
  const records = lines.slice(1).map(splitCsvLine);
  for (const r of records) {
    if (r.length !== header.length) throw new BadRequestException('CSV row has wrong number of columns');
  }
  return { header, records };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

@Injectable()
export class ReconciliationService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async createImport(context: TenantContext, req: ImportRequest): Promise<unknown> {
    if (!isUuid(req.runId)) throw new BadRequestException('runId must be a uuid');
    if (typeof req.csv !== 'string' || req.csv.trim().length === 0) throw new BadRequestException('csv is required');
    const fileName = req.fileName && req.fileName.trim().length > 0 ? req.fileName.trim() : 'incumbent.csv';
    const content = req.csv;
    const hash = sha256(content);
    // validate parse now (fail closed)
    parseIncumbent(content, fileName, hash);

    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query('SELECT id FROM payroll_runs WHERE tenant_id=$1 AND id=$2', [context.tenantId, req.runId]);
      if (run.rows.length === 0) throw new NotFoundException('payroll run not found');
      const r = await client.query<{ id: string }>(
        `INSERT INTO reconciliation_imports (tenant_id, run_id, file_name, file_sha256, raw_content, imported_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [context.tenantId, req.runId, fileName, hash, content, context.userId],
      );
      return { id: r.rows[0]!.id, runId: req.runId, fileName, fileSha256: hash, status: 'IMPORTED' };
    });
  }

  async compare(context: TenantContext, importId: string): Promise<unknown> {
    if (!isUuid(importId)) throw new BadRequestException('import id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const imp = await client.query<{
        id: string; run_id: string; file_name: string; file_sha256: string; raw_content: string;
      }>(
        `SELECT id, run_id, file_name, file_sha256, raw_content FROM reconciliation_imports WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, importId],
      );
      if (imp.rows.length === 0) throw new NotFoundException('import not found');
      const row = imp.rows[0]!;
      const parsed = parseIncumbent(row.raw_content, row.file_name, row.file_sha256);

      // our side
      const statements = await client.query<{
        employee_id: string; net_paisa: string; gross_paisa: string;
      }>(
        `SELECT employee_id, net_paisa, gross_paisa FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
        [context.tenantId, row.run_id],
      );
      const empCodes = await client.query<{ id: string; employee_code: string }>(
        `SELECT id, employee_code FROM employees WHERE tenant_id=$1`,
        [context.tenantId],
      );
      const codeById = new Map(empCodes.rows.map((e) => [e.id, e.employee_code]));

      const lines = await client.query<{
        employee_id: string; component_code: string; amount_paisa: string;
      }>(
        `SELECT employee_id, component_code, amount_paisa FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`,
        [context.tenantId, row.run_id],
      );

      const ourByEmp = new Map<string, { gross: bigint; net: bigint; components: Map<string, bigint> }>();
      for (const s of statements.rows) {
        const code = codeById.get(s.employee_id) ?? s.employee_id;
        ourByEmp.set(code, { gross: BigInt(s.gross_paisa), net: BigInt(s.net_paisa), components: new Map() });
      }
      for (const l of lines.rows) {
        const code = codeById.get(l.employee_id) ?? l.employee_id;
        const e = ourByEmp.get(code);
        if (!e) continue;
        const prev = e.components.get(l.component_code) ?? 0n;
        e.components.set(l.component_code, prev + BigInt(l.amount_paisa));
      }

      // delete existing differences for this import
      await client.query(`DELETE FROM reconciliation_differences WHERE tenant_id=$1 AND import_id=$2`, [context.tenantId, importId]);

      let diffCount = 0;
      const employees = new Set<string>([...ourByEmp.keys(), ...parsed.rows.keys()]);
      for (const emp of employees) {
        const ours = ourByEmp.get(emp);
        const theirs = parsed.rows.get(emp);
        if (!ours || !theirs) {
          // missing employee -> one difference
          const ourAmt = ours ? ours.net : 0n;
          const theirAmt = theirs ? theirs.net : 0n;
          await client.query(
            `INSERT INTO reconciliation_differences (tenant_id, import_id, run_id, employee_code, component_code, our_paisa, their_paisa, difference_paisa)
             VALUES ($1,$2,$3,$4,'EMPLOYEE_MISSING',$5,$6,$7)`,
            [context.tenantId, importId, row.run_id, emp, ourAmt.toString(), theirAmt.toString(), (ourAmt - theirAmt).toString()],
          );
          diffCount++;
          continue;
        }
        // components union including GROSS, NET
        const codes = new Set<string>([...ours.components.keys(), ...theirs.components.keys(), 'GROSS', 'NET']);
        for (const comp of codes) {
          const ourAmt = comp === 'GROSS' ? ours.gross : comp === 'NET' ? ours.net : (ours.components.get(comp) ?? 0n);
          // The FILE defines the scope: a component the incumbent did not
          // report cannot be compared, and reporting it as a difference would
          // bury the differences that matter in noise. GROSS and NET are
          // always compared - they cover everything.
          const theirHas = comp === 'GROSS' || comp === 'NET' ? true : theirs.components.has(comp);
          if (!theirHas) continue;
          const theirAmt = comp === 'GROSS' ? theirs.gross : comp === 'NET' ? theirs.net : (theirs.components.get(comp) ?? 0n);
          if (ourAmt !== theirAmt) {
            await client.query(
              `INSERT INTO reconciliation_differences (tenant_id, import_id, run_id, employee_code, component_code, our_paisa, their_paisa, difference_paisa)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [context.tenantId, importId, row.run_id, emp, comp, ourAmt.toString(), theirAmt.toString(), (ourAmt - theirAmt).toString()],
            );
            diffCount++;
          }
        }
      }

      await client.query(`UPDATE reconciliation_imports SET status='COMPARED' WHERE tenant_id=$1 AND id=$2`, [context.tenantId, importId]);

      return { importId, runId: row.run_id, differences: diffCount };
    });
  }

  async classify(context: TenantContext, diffId: string, req: ClassifyRequest): Promise<unknown> {
    if (!isUuid(diffId)) throw new BadRequestException('difference id must be a uuid');
    if (!['DATA', 'RULE', 'BUG'].includes(req.classification)) throw new BadRequestException('invalid classification');
    if (typeof req.note !== 'string' || req.note.trim().length === 0) throw new BadRequestException('note is required');
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `UPDATE reconciliation_differences
            SET classification=$3, resolution_note=$4, classified_by=$5, classified_at=now()
          WHERE tenant_id=$1 AND id=$2
          RETURNING id, classification, resolution_note, classified_at`,
        [context.tenantId, diffId, req.classification, req.note.trim(), context.userId],
      );
      if (r.rows.length === 0) throw new NotFoundException('difference not found');
      return r.rows[0];
    });
  }

  async report(context: TenantContext, importId: string): Promise<unknown> {
    if (!isUuid(importId)) throw new BadRequestException('import id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const imp = await client.query<{
        id: string; run_id: string; file_name: string; file_sha256: string; status: string; imported_by: string; imported_at: Date;
      }>(
        `SELECT id, run_id, file_name, file_sha256, status, imported_by, imported_at FROM reconciliation_imports WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, importId],
      );
      if (imp.rows.length === 0) throw new NotFoundException('import not found');
      const i = imp.rows[0]!;
      const run = await client.query<{
        id: string; engine_version: string; snapshot_hash: string | null; input_hash: string | null; result_hash: string | null; created_by: string | null; locked_at: Date | null;
      }>(
        `SELECT id, engine_version, snapshot_hash, input_hash, result_hash, created_by, locked_at FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, i.run_id],
      );
      const r = run.rows[0]!;
      const diffs = await client.query<{
        id: string; employee_code: string; component_code: string; our_paisa: string; their_paisa: string; difference_paisa: string;
        classification: string | null; resolution_note: string | null; classified_by: string | null; classified_at: Date | null;
      }>(
        `SELECT id, employee_code, component_code, our_paisa, their_paisa, difference_paisa, classification, resolution_note, classified_by, classified_at
           FROM reconciliation_differences WHERE tenant_id=$1 AND import_id=$2 ORDER BY employee_code, component_code`,
        [context.tenantId, importId],
      );
      const differences = diffs.rows.map((d) => ({
        id: d.id,
        employeeCode: d.employee_code,
        componentCode: d.component_code,
        ourPaise: d.our_paisa,
        theirPaise: d.their_paisa,
        differencePaise: d.difference_paisa,
        classification: d.classification,
        resolutionNote: d.resolution_note,
        classifiedBy: d.classified_by,
        classifiedAt: d.classified_at,
      }));
      const totalOur = differences.reduce((t, d) => t + BigInt(d.ourPaise), 0n);
      const totalTheir = differences.reduce((t, d) => t + BigInt(d.theirPaise), 0n);
      const totalDiff = differences.reduce((t, d) => t + BigInt(d.differencePaise), 0n);

      const report = {
        import: {
          id: i.id,
          runId: i.run_id,
          fileName: i.file_name,
          fileSha256: i.file_sha256,
          status: i.status,
          importedBy: i.imported_by,
          importedAt: i.imported_at,
        },
        run: {
          id: r.id,
          engineVersion: r.engine_version,
          snapshotHash: r.snapshot_hash,
          inputHash: r.input_hash,
          resultHash: r.result_hash,
          createdBy: r.created_by,
          lockedAt: r.locked_at,
        },
        differences,
        totals: {
          differenceCount: differences.length,
          ourTotalPaise: totalOur.toString(),
          theirTotalPaise: totalTheir.toString(),
          differenceTotalPaise: totalDiff.toString(),
        },
      };
      const reportHash = sha256(JSON.stringify(report));
      return { ...report, reportHash };
    });
  }
}

function parseIncumbent(content: string, fileName: string, sha: string): ParsedIncumbent {
  const { header, records } = parseCsv(content);
  const lower = header.map((h) => h.toLowerCase());
  const codeIdx = lower.findIndex((h) => h === 'employee_code' || h === 'employee' || h === 'emp_code');
  if (codeIdx < 0) throw new BadRequestException('CSV must contain an employee_code column');
  const grossIdx = lower.findIndex((h) => h === 'gross_paisa' || h === 'gross' || h === 'gross_rupees');
  const netIdx = lower.findIndex((h) => h === 'net_paisa' || h === 'net' || h === 'net_rupees');
  if (grossIdx < 0) throw new BadRequestException('CSV must contain a gross column');
  if (netIdx < 0) throw new BadRequestException('CSV must contain a net column');

  const grossRupees = lower[grossIdx]!.endsWith('rupees');
  const netRupees = lower[netIdx]!.endsWith('rupees');

  const rows = new Map<string, { gross: bigint; net: bigint; components: Map<string, bigint> }>();
  for (const rec of records) {
    const code = rec[codeIdx]!;
    if (!code) throw new BadRequestException('empty employee_code');
    if (rows.has(code)) throw new BadRequestException(`duplicate employee_code: ${code}`);
    const gross = parseAmount(rec[grossIdx]!, grossRupees);
    const net = parseAmount(rec[netIdx]!, netRupees);
    const components = new Map<string, bigint>();
    for (let i = 0; i < header.length; i++) {
      if (i === codeIdx || i === grossIdx || i === netIdx) continue;
      const col = lower[i]!;
      const compCode = col.replace(/_paisa$|_rupees$|_rupee$/, '').toUpperCase();
      if (!compCode) continue;
      const rupees = col.endsWith('rupees') || col.endsWith('rupee');
      const amt = parseAmount(rec[i]!, rupees);
      components.set(compCode, amt);
    }
    rows.set(code, { gross, net, components });
  }
  if (rows.size === 0) throw new BadRequestException('CSV has no data rows');
  return { fileName, sha256: sha, rows };
}