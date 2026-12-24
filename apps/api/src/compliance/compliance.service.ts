import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

type ItemRow = {
  id: string;
  tenant_id: string;
  period_id: string;
  run_id: string | null;
  obligation_type: string;
  state_code: string | null;
  local_body: string | null;
  due_date: string;
  amount_paisa: string;
};

type FilingRow = {
  id: string;
  item_id: string;
  filing_date: string;
  reference: string | null;
  amount_filed_paisa: string;
  difference_paisa: string;
  created_at: string;
};

const COMPONENTS: Record<string, string[]> = {
  PF_ECR: ['PF_EMPLOYEE', 'VPF', 'PF_EMPLOYER_EPS', 'PF_EMPLOYER_EPF', 'EDLI', 'EDLI_ADMIN'],
  ESI: ['ESI_EMPLOYEE', 'ESI_EMPLOYER'],
  PT: ['PT'],
  LWF: ['LWF_EMPLOYEE', 'LWF_EMPLOYER'],
  TDS_24Q: ['TDS'],
  PT_CHALLAN: ['PT'],
  TDS_PAYMENT: ['TDS'],
};

const PER_STATE = new Set(['PT', 'LWF', 'PT_CHALLAN']);

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function firstOfNextMonth(periodStart: string): string {
  const y = Number(periodStart.slice(0, 4));
  const m = Number(periodStart.slice(5, 7));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-01`;
}

@Injectable()
export class ComplianceService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async calendar(context: TenantContext, period: string, state?: string): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const [y, m] = period.split('-').map(Number);
      const periodRow = await client.query<{ id: string; start_date: string; end_date: string }>(
        `SELECT id, start_date::text AS start_date, end_date::text AS end_date
           FROM payroll_periods WHERE tenant_id = $1 AND year = $2 AND month = $3
           ORDER BY start_date, id LIMIT 1`,
        [context.tenantId, y, m],
      );
      const p = periodRow.rows[0];
      if (!p) return { period, items: [] };

      // latest run for period
      const runRow = await client.query<{ id: string }>(
        `SELECT id FROM payroll_runs WHERE tenant_id = $1 AND period_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [context.tenantId, p.id],
      );
      const runId = runRow.rows[0]?.id ?? null;

      // aggregate amounts from run
      const agg: Map<string, { state: string | null; local: string | null; amount: bigint }> = new Map();
      if (runId) {
        const lines = await client.query<{
          component_code: string;
          amount_paisa: string;
          state_code: string | null;
        }>(
          `SELECT pl.component_code, pl.amount_paisa::text AS amount_paisa, w.state_code
             FROM payroll_lines pl
             JOIN payroll_statements ps ON ps.tenant_id = pl.tenant_id AND ps.run_id = pl.run_id AND ps.employee_id = pl.employee_id
             JOIN employees e ON e.tenant_id = pl.tenant_id AND e.id = pl.employee_id
             LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
            WHERE pl.tenant_id = $1 AND pl.run_id = $2`,
          [context.tenantId, runId],
        );

        // group lines by component and state
        const byCompState = new Map<string, bigint>(); // key comp|state
        for (const r of lines.rows) {
          const key = `${r.component_code}|${r.state_code ?? ''}`;
          const prev = byCompState.get(key) ?? 0n;
          byCompState.set(key, prev + BigInt(r.amount_paisa));
        }

        const dueDateBase = firstOfNextMonth(p.start_date);

        for (const [obligation, codes] of Object.entries(COMPONENTS)) {
          // determine states
          const states = PER_STATE.has(obligation)
            ? [...new Set(lines.rows.map((r) => r.state_code ?? ''))]
            : [null];

          for (const st of states) {
            if (state && st !== null && st !== state) continue;
            if (state && st === null && state) {
              // keep non-state items regardless? filter by state param only applies to stateful
            }
            let amount = 0n;
            for (const code of codes) {
              if (PER_STATE.has(obligation)) {
                amount += byCompState.get(`${code}|${st ?? ''}`) ?? 0n;
              } else {
                // sum across all states
                for (const [k, v] of byCompState) {
                  if (k.startsWith(code + '|')) amount += v;
                }
              }
            }
            // de-dup: for non-state obligations, states loop is [null] only
            if (amount <= 0n && obligation !== 'PF_ECR') {
              // still include? skip zero amounts to avoid noise, but PF maybe
            }
            if (amount === 0n) continue;

            const stateCode = st === '' ? null : st;
            if (state && PER_STATE.has(obligation) && stateCode !== state) continue;
            if (state && !PER_STATE.has(obligation)) {
              // state filter does not hide global items
            }

            const dueDate = addDays(dueDateBase, obligation === 'TDS_PAYMENT' ? 6 : 14);

            // upsert item
            await client.query<{ id: string }>(
              `INSERT INTO compliance_calendar_items
                 (tenant_id, period_id, run_id, obligation_type, state_code, local_body, due_date, amount_paisa)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
               ON CONFLICT (tenant_id, period_id, obligation_type, COALESCE(state_code,''), COALESCE(local_body,''))
               DO UPDATE SET run_id = EXCLUDED.run_id, amount_paisa = EXCLUDED.amount_paisa, due_date = EXCLUDED.due_date
               RETURNING id`,
              [context.tenantId, p.id, runId, obligation, stateCode, null, dueDate, amount.toString()],
            );
            agg.set(`${obligation}|${stateCode ?? ''}`, { state: stateCode, local: null, amount });
            // store id mapping by pushing later
          }
        }
      }

      // fetch items (possibly existing from previous runs) for period
      let itemQuery = `SELECT id, tenant_id, period_id, run_id, obligation_type, state_code, local_body, due_date::text AS due_date, amount_paisa::text AS amount_paisa
                         FROM compliance_calendar_items WHERE tenant_id = $1 AND period_id = $2`;
      const params: unknown[] = [context.tenantId, p.id];
      if (state) {
        itemQuery += ` AND (state_code IS NULL OR state_code = $3)`;
        params.push(state);
      }
      itemQuery += ` ORDER BY due_date, obligation_type`;
      const items = await client.query<ItemRow>(itemQuery, params);

      // filings per item
      const itemIds = items.rows.map((r) => r.id);
      const filingsByItem = new Map<string, FilingRow[]>();
      if (itemIds.length > 0) {
        const f = await client.query<FilingRow>(
          `SELECT id, item_id, filing_date::text AS filing_date, reference, amount_filed_paisa::text AS amount_filed_paisa, difference_paisa::text AS difference_paisa, created_at::text AS created_at
             FROM compliance_filings WHERE tenant_id = $1 AND item_id = ANY($2::uuid[])
             ORDER BY created_at`,
          [context.tenantId, itemIds],
        );
        for (const row of f.rows) {
          const list = filingsByItem.get(row.item_id) ?? [];
          list.push(row);
          filingsByItem.set(row.item_id, list);
        }
      }

      const resultItems = items.rows.map((r) => {
        const filings = filingsByItem.get(r.id) ?? [];
        const last = filings[filings.length - 1];
        let status = 'NOT_FILED';
        let difference: string | null = null;
        if (last) {
          const diff = BigInt(last.difference_paisa);
          if (diff === 0n) status = 'FILED';
          else status = 'FILED_WITH_DIFFERENCE';
          difference = last.difference_paisa;
        }
        return {
          id: r.id,
          period,
          obligationType: r.obligation_type,
          stateCode: r.state_code,
          localBody: r.local_body,
          dueDate: r.due_date,
          amountDuePaise: r.amount_paisa,
          status,
          filings: filings.map((fl) => ({
            id: fl.id,
            filingDate: fl.filing_date,
            reference: fl.reference,
            amountFiledPaise: fl.amount_filed_paisa,
            differencePaise: fl.difference_paisa,
            createdAt: fl.created_at,
          })),
          lastFiling: last
            ? {
                id: last.id,
                filingDate: last.filing_date,
                reference: last.reference,
                amountFiledPaise: last.amount_filed_paisa,
                differencePaise: last.difference_paisa,
              }
            : null,
          differencePaise: difference,
        };
      });

      return { period, items: resultItems };
    });
  }

  async recordFiling(context: TenantContext, itemId: string, body: any): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const item = await client.query<ItemRow>(
        `SELECT id, amount_paisa::text AS amount_paisa FROM compliance_calendar_items WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, itemId],
      );
      const row = item.rows[0] as { id: string; amount_paisa: string } | undefined;
      if (!row) throw new NotFoundException('compliance item not found');
      const due = BigInt(row.amount_paisa);
      const filed = BigInt(String(body.amountFiledPaise));
      const diff = filed - due;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO compliance_filings (tenant_id, item_id, filing_date, reference, amount_filed_paisa, difference_paisa, filed_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [context.tenantId, itemId, body.filingDate, body.reference ?? null, filed.toString(), diff.toString(), context.userId ?? null],
      );
      return { id: (ins.rows[0] as { id: string }).id, itemId, differencePaise: diff.toString() };
    });
  }

  async summary(context: TenantContext, period: string): Promise<unknown> {
    const cal: any = await this.calendar(context, period);
    const items = cal.items as any[];
    const byObligation: Record<string, { due: string; filed: string; difference: string; count: number }> = {};
    let totalDue = 0n;
    let totalFiled = 0n;
    for (const it of items) {
      const key = it.obligationType;
      if (!byObligation[key]) byObligation[key] = { due: '0', filed: '0', difference: '0', count: 0 };
      const due = BigInt(it.amountDuePaise);
      const filed = it.lastFiling ? BigInt(it.lastFiling.amountFiledPaise) : 0n;
      byObligation[key].due = (BigInt(byObligation[key].due) + due).toString();
      byObligation[key].filed = (BigInt(byObligation[key].filed) + filed).toString();
      byObligation[key].difference = (BigInt(byObligation[key].difference) + (filed - due)).toString();
      byObligation[key].count += 1;
      totalDue += due;
      totalFiled += filed;
    }
    return {
      period,
      totalsByObligation: byObligation,
      totalDuePaise: totalDue.toString(),
      totalFiledPaise: totalFiled.toString(),
      differencePaise: (totalFiled - totalDue).toString(),
    };
  }
}
