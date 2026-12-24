import { describe, expect, it } from 'vitest';
import { VERIFIED_RULE_PACKS } from '../src/index.js';
import {
  OWNER_FIXED_SLOTS,
  ownerEsicFormulaPaise,
  ownerPfFormulaPaise,
  parseRupeesExactToPaise,
  runConventionReconciliation,
  type ReconcileCanonicalRow,
} from '../src/convention-reconcile.js';

const R = (rupees: number): string => (BigInt(Math.round(rupees)) * 100n).toString();

function row(overrides: Partial<ReconcileCanonicalRow> = {}): ReconcileCanonicalRow {
  const fixedPaise: Record<string, string> = {};
  for (const s of OWNER_FIXED_SLOTS) fixedPaise[s.code] = '0';
  fixedPaise.BASIC = R(30000);
  fixedPaise.HRA = R(12000);
  fixedPaise.OTHER = R(2000);
  // Prorated full month (P_Days = M_Days = 30): earned == fixed.
  const earnedSheetPaise = { ...fixedPaise };
  return {
    file: 'synthetic.xlsx',
    sheet: 'S',
    excelRow: 10,
    hasEmployeeCode: true,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    financialYear: '2026-27',
    stateCode: 'WB',
    mDays: 30,
    pDays: 30,
    fixedPaise,
    earnedSheetPaise,
    eGrossPaise: R(44000),
    incentivePaise: R(1000),
    travelReimPaise: R(0),
    totalGrossEarnedPaise: R(45000),
    empPfPaise: ownerPfFormulaPaise(BigInt(R(30000)) + BigInt(R(2000))), // client formula PF (3200? cap 3000)
    empEsicPaise: '0',
    ptPaise: R(150),
    lwfPaise: R(20),
    otherDedPaise: R(0),
    // Intentionally set NET so accounting identity holds vs engine only when sub-deltas account for it:
    // we compute a placeholder; specific tests adjust it.
    netPaise: R(44830),
    ...overrides,
  };
}

const rulePacks = VERIFIED_RULE_PACKS as never[];

describe('runConventionReconciliation', () => {
  it('parseRupeesExactToPaise is exact integer-string math, flags sub-paisa rounding and never returns 0 for junk', () => {
    expect(parseRupeesExactToPaise('15000.50')).toEqual({ paise: '1500050', subPaisa: false });
    expect(parseRupeesExactToPaise('15,000')).toEqual({ paise: '1500000', subPaisa: false });
    expect(parseRupeesExactToPaise('6580.12208805636')).toEqual({ paise: '658012', subPaisa: true });
    expect(parseRupeesExactToPaise('0.005')).toEqual({ paise: '1', subPaisa: true }); // half-up to nearest paisa
    expect(parseRupeesExactToPaise('N/A')).toEqual({ paise: null, subPaisa: false });
    expect(parseRupeesExactToPaise(null)).toEqual({ paise: null, subPaisa: false });
  });

  it('owner formula helpers match exact whole-rupee rounding and caps', () => {
    // Base Rs 32,000 -> 12% = Rs 3,840 capped at Rs 3,000 -> 300000 paise.
    expect(ownerPfFormulaPaise(BigInt(R(32000)))).toBe('300000');
    // Base Rs 20,000 -> 12% = Rs 2,400.
    expect(ownerPfFormulaPaise(BigInt(R(20000)))).toBe(R(2400));
    // ESIC base Rs 10,000 -> 0.75% = Rs 75 -> 7500 paise; above Rs 21,000 -> nil.
    expect(ownerEsicFormulaPaise(BigInt(R(10000)), 2100000n)).toBe(R(75));
    expect(ownerEsicFormulaPaise(BigInt(R(21001)), 2100000n)).toBe('0');
  });

  it('classifies PF base convention difference as RULE and a broken net identity as UNEXPLAINED', () => {
    const r = row();
    // Compute engine NET via one run with sheet net temporarily equal to a consistent placeholder:
    // First run tells us the engine's PF difference; net identity is tested with a tampered net below.
    const out = runConventionReconciliation([r], { rulePacks, esiLimitPaise: 2100000n });
    const pfDiffs = out.overlay.differences.filter((d) => d.metric === 'PF');
    for (const d of pfDiffs) {
      expect(d.classification).toBe('RULE');
      expect(d.reasonCode).toBe('PF_BASE_STATUTORY_VS_CLIENT_BASIC_OTHER');
    }

    // Tamper net away from gross-minus-deductions by Rs 10: net delta must fail identity -> UNEXPLAINED.
    const tampered = row({ netPaise: (BigInt(r.netPaise) + 1000n).toString() });
    const out2 = runConventionReconciliation([tampered], { rulePacks, esiLimitPaise: 2100000n });
    const netDiffs = out2.overlay.differences.filter((d) => d.metric === 'NET');
    expect(netDiffs.length).toBe(1);
    expect(netDiffs[0]!.classification).toBe('UNEXPLAINED');
    expect(out2.overlay.byClassification.UNEXPLAINED).toBeGreaterThanOrEqual(1);
    expect(out2.overlay.unexplainedRefs[0]).toMatchObject({
      file: 'synthetic.xlsx',
      sheet: 'S',
      excelRow: 10,
      metric: 'NET',
    });
    // Returned summary carries NO paise amounts anywhere.
    expect(JSON.stringify(out2.overlay)).not.toContain('4500000');
  });

  it('classifies P_Days > M_Days proration mismatch as DATA', () => {
    // 32 P_Days on 30 M_Days: sheet prorates BASIC earned above full month (32,000 vs 30,000).
    const earnedSheetPaise: Record<string, string> = { ...row().earnedSheetPaise, BASIC: R(32000) };
    const eGross = (BigInt(earnedSheetPaise.BASIC ?? '0') + BigInt(earnedSheetPaise.HRA ?? '0') + BigInt(earnedSheetPaise.OTHER ?? '0')).toString();
    const r = row({
      pDays: 32,
      mDays: 30,
      earnedSheetPaise,
      eGrossPaise: eGross,
      totalGrossEarnedPaise: (BigInt(eGross) + BigInt(row().incentivePaise)).toString(),
    });
    const out = runConventionReconciliation([r], { rulePacks, esiLimitPaise: 2100000n });
    const earned = out.overlay.differences.filter((d) => d.metric === 'EARNED_GROSS');
    expect(earned.length).toBe(1);
    expect(earned[0]!.classification).toBe('DATA');
    expect(earned[0]!.reasonCode).toBe('P_DAYS_ABOVE_M_DAYS_PRORATION_CLAMP');
    expect(out.overlay.dataFlags.pDaysAboveMDays).toBe(1);
  });
});
