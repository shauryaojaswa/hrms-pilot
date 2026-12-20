/**
 * Arrears: the payoff of effective-dated data.
 *
 * When a fact changes for a period that is already LOCKED (a backdated salary
 * revision, an attendance regularisation after the payroll lock), we do not
 * edit history. We recompute the affected period under ITS OWN rule-pack and
 * engine versions and post the difference as arrears in the current run.
 */
import { paise, type Paise } from '@hrms/money';
import type { ComponentKind, OneTimeEntry, PayrollResult } from './types.js';

const ZERO = paise(0);

export interface ArrearsDelta {
  code: string;
  name: string;
  kind: ComponentKind;
  deltaPaise: Paise;
  beforePaise?: Paise;
  afterPaise?: Paise;
}

export interface ArrearsResult {
  employeeId: string;
  deltas: ArrearsDelta[];
  netDeltaPaise: Paise;
}

function aggregate(result: PayrollResult): Map<string, { name: string; kind: ComponentKind; amount: Paise }> {
  const map = new Map<string, { name: string; kind: ComponentKind; amount: Paise }>();
  for (const line of result.lines) {
    if (line.kind === 'INFORMATIONAL') continue;
    const key = `${line.kind}::${line.code}`;
    const existing = map.get(key);
    if (existing) {
      existing.amount = (existing.amount + line.amountPaise) as Paise;
    } else {
      map.set(key, { name: line.name, kind: line.kind, amount: line.amountPaise });
    }
  }
  return map;
}

/**
 * Difference between what was PAID (locked run) and what SHOULD have been paid
 * (recomputation with corrected facts, same rule-pack versions).
 */
export function diffPayrollResults(locked: PayrollResult, recomputed: PayrollResult): ArrearsResult {
  const before = aggregate(locked);
  const after = aggregate(recomputed);
  const keys = new Set([...before.keys(), ...after.keys()]);
  const deltas: ArrearsDelta[] = [];

  for (const key of [...keys].sort()) {
    const old = before.get(key);
    const now = after.get(key);
    const delta = ((now?.amount ?? ZERO) - (old?.amount ?? ZERO)) as Paise;
    if (delta === ZERO) continue;
    const reference = now ?? old!;
    deltas.push({
      code: reference.name === '' ? key : key.split('::')[1]!,
      name: reference.name,
      kind: reference.kind,
      deltaPaise: delta,
      beforePaise: (old?.amount ?? ZERO) as Paise,
      afterPaise: (now?.amount ?? ZERO) as Paise,
    });
  }

  return {
    employeeId: locked.employeeId,
    deltas,
    netDeltaPaise: (recomputed.netPaise - locked.netPaise) as Paise,
  };
}

/**
 * Convert arrears deltas into one-time entries for the CURRENT open run.
 *
 * Statutory bases are deliberately excluded: PF/ESI on arrears follow the
 * rules of the period in which arrears are PAID, and the rule-pack decides
 * that — not a blanket assumption here.
 *
 * THE SIGN AND THE KIND MUST AGREE. A delta is a movement of a line, and the
 * line's kind says what that movement does to the employee's NET pay:
 *
 *   • an EARNING line moving by Δ moves the net by +Δ, and
 *   • a DEDUCTION line moving by Δ moves the net by −Δ.
 *
 * The one-time entry carries the same movement, so:
 *
 *   • a movement that pays money is an EARNING entry, and
 *   • a movement that takes money back is a DEDUCTION entry (a recovery).
 *
 * A negative EARNING delta is therefore a RECOVERY, not an earning with a
 * negative amount: the old code kept `kind: 'EARNING'` and took the absolute
 * value, so a salary correction that REDUCED the pay was paid out AGAIN as a
 * positive one-time earning — the overpayment was made twice. The same held
 * for a deduction that shrank (a statutory share that was over-deducted): it
 * must come BACK, so it becomes an earning.
 *
 * The entries therefore reproduce `netDeltaPaise` EXACTLY: they are the
 * difference between what was paid and what was due.
 */
export function arrearsToOneTimeEntries(
  result: ArrearsResult,
  periodLabel: string,
  meta?: { version?: string | null; periodStart?: string; periodEnd?: string },
): OneTimeEntry[] {
  return result.deltas
    .filter((delta) => delta.kind === 'EARNING' || delta.kind === 'DEDUCTION')
    .map((delta) => {
      // What the delta does to the employee's net pay.
      const netMovement =
        delta.kind === 'EARNING' ? delta.deltaPaise : (-delta.deltaPaise as Paise);
      const kind = netMovement < ZERO ? ('DEDUCTION' as const) : ('EARNING' as const);
      const amountPaise = (netMovement < ZERO ? -netMovement : netMovement) as Paise;
      return {
        code: `ARREARS_${delta.code}`,
        name: `Arrears — ${delta.name} (${periodLabel})`,
        kind,
        amountPaise,
        // Arrears of salary are wages when paid; the exact wage character of the
        // original line is not carried on PayrollLine, so earnings use the
        // general wages character. Deduction entries never enter the wage pool.
        character: kind === 'EARNING' ? ('SPECIAL_ALLOWANCE' as const) : ('REIMBURSEMENT' as const),
        tdsWage: kind === 'EARNING',
        trace: {
          rule: 'ARREARS',
          formula: 'revised - paid',
          inputs: {
            periodLabel,
            version: meta?.version ?? null,
            beforePaise: (delta.beforePaise ?? ZERO).toString(),
            afterPaise: (delta.afterPaise ?? ZERO).toString(),
            deltaPaise: delta.deltaPaise.toString(),
          },
          arrears: {
            version: meta?.version ?? null,
            periodLabel,
            periodStart: meta?.periodStart,
            periodEnd: meta?.periodEnd,
            beforePaise: (delta.beforePaise ?? ZERO).toString(),
            afterPaise: (delta.afterPaise ?? ZERO).toString(),
            deltaPaise: delta.deltaPaise.toString(),
          },
          notes: [
            `Arrears for ${delta.name}: paid ${(delta.beforePaise ?? ZERO).toString()} paise, due ${(delta.afterPaise ?? ZERO).toString()} paise, delta ${delta.deltaPaise.toString()} paise.`,
          ],
        },
      };
    });
}

/**
 * Paid-once rule for arrears:
 *  - An arrears is identified by (employee, revision valid_from, source period).
 *  - It is paid only if no salary_revision_arrears row exists for that key.
 *  - The row is written when the run that contains the arrears line is persisted.
 *  - A retry of the same run is idempotent (persistRunOutput refuses to re-write).
 *  - A later period's run must not re-inject an arrears whose key already exists.
 */
export function arrearsDedupKey(
  employeeId: string,
  revisionValidFrom: string,
  sourcePeriodId: string | null = null,
): string {
  return employeeId + '|' + revisionValidFrom + '|' + (sourcePeriodId ?? '');
}
