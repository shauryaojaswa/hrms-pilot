/**
 * State-wise Professional Tax and Labour Welfare Fund rule-packs.
 *
 * Source of truth: STATE-RULES-RESEARCH-2026-12-17.md (primary sources read
 * 17 Dec 2026) and docs/ALGORITHMS.md. Packs are effective-dated; amounts are
 * rupee strings converted to paise at load time.
 *
 * Coverage rule: a state gets a LIVE pack only when its slabs and collection
 * mechanics were verified from a primary source. States whose law is
 * unverified (see UNENCODED note at the bottom) are deliberately absent — a
 * payroll for them fails loudly with a RulePackError instead of guessing.
 */
import { rupeesToPaise as R } from '@hrms/money';
import type { LwfPayload, PtPayload, PtSlab, PtVariant, RulePack } from './rulepacks.js';

const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

// ───────────────────────── helpers ─────────────────────────

function slab(min: string, max: string | null, amount: string, overrideAmount?: string): PtSlab {
  const result: PtSlab = {
    minPaise: R(min),
    maxPaise: max === null ? null : R(max),
    amountPaise: R(amount),
  };
  if (overrideAmount !== undefined) result.overrideAmountPaise = R(overrideAmount);
  return result;
}

function variant(slabs: PtSlab[], overrides: Partial<PtVariant> = {}): PtVariant {
  return {
    gender: null,
    ageMinYears: null,
    ageMaxYears: null,
    frequency: 'MONTHLY',
    chargeMonths: ALL_MONTHS,
    basis: 'GROSS',
    slabBasis: 'MONTHLY',
    monthOverride: null,
    slabs,
    ...overrides,
  };
}

function ptPack(args: {
  state: string;
  version: string;
  from: string;
  to?: string;
  variants: PtVariant[];
  notes: string[];
  localBody?: string | null;
}): RulePack<PtPayload> {
  return {
    code: 'PT',
    version: args.version,
    effectiveFrom: args.from,
    effectiveTo: args.to ?? null,
    state: args.state,
    localBody: args.localBody ?? null,
    notes: args.notes,
    payload: { variants: args.variants },
  };
}

/** A state that does not levy PT (never levied, exempted, or repealed). */
function ptNone(state: string, version: string, from: string, notes: string[]): RulePack<PtPayload> {
  return ptPack({
    state,
    version,
    from,
    notes,
    variants: [variant([slab('0', null, '0')], { chargeMonths: [] })],
  });
}

interface LwfSpec {
  state: string;
  version: string;
  from: string;
  to?: string;
  frequency: LwfPayload['frequency'];
  chargeMonths: number[];
  employeePaise?: string;
  employerPaise?: string;
  employeeRate?: string;
  employeeCap?: string;
  employerRate?: string;
  employerCap?: string;
  employerMinPerEstablishment?: string;
  supervisoryAbove?: string;
  wageThreshold?: string;
  notes: string[];
}

function lwfPack(spec: LwfSpec): RulePack<LwfPayload> {
  return {
    code: 'LWF',
    version: spec.version,
    effectiveFrom: spec.from,
    effectiveTo: spec.to ?? null,
    state: spec.state,
    localBody: null,
    notes: spec.notes,
    payload: {
      frequency: spec.frequency,
      chargeMonths: spec.chargeMonths,
      employeePaise: R(spec.employeePaise ?? '0'),
      employerPaise: R(spec.employerPaise ?? '0'),
      employeeRate: spec.employeeRate ?? null,
      employeeCapPaise: spec.employeeCap === undefined ? null : R(spec.employeeCap),
      employerRate: spec.employerRate ?? null,
      employerCapPaise: spec.employerCap === undefined ? null : R(spec.employerCap),
      employerMinPerEstablishmentPaise:
        spec.employerMinPerEstablishment === undefined ? null : R(spec.employerMinPerEstablishment),
      wageThresholdPaise: spec.wageThreshold === undefined ? null : R(spec.wageThreshold),
      supervisoryExclusionAbovePaise: spec.supervisoryAbove === undefined ? null : R(spec.supervisoryAbove),
    },
  };
}

function lwfNone(state: string, notes: string[]): RulePack<LwfPayload> {
  return {
    code: 'LWF',
    version: 'none',
    effectiveFrom: '2000-01-01',
    effectiveTo: null,
    state,
    localBody: null,
    notes,
    payload: {
      frequency: 'ANNUAL',
      chargeMonths: [],
      employeePaise: R('0'),
      employerPaise: R('0'),
      employeeRate: null,
      employeeCapPaise: null,
      employerRate: null,
      employerCapPaise: null,
      employerMinPerEstablishmentPaise: null,
      wageThresholdPaise: null,
      supervisoryExclusionAbovePaise: null,
    },
  };
}

// ───────────────────── PT — states that levy ─────────────────────

const ptAndhraPradesh = ptPack({
  state: 'AP',
  version: '2013.02.06',
  from: '2013-02-06',
  notes: [
    'Nil ≤₹15,000; ₹150 for ₹15,001–₹20,000; ₹200 above ₹20,000 per month. Annual max ₹2,400 for salaried.',
    'First Schedule substituted by AP Act 12 of 2013 (deemed in force 6 Feb 2013); parent Act AP Act 22 of 1987.',
    'Salary/wages basis (s.2(m)) includes pay, DA and all other regular remuneration; excludes bonus and gratuity.',
    'Exemptions (s.31 and Schedule categories: agriculturalists, religious duties, listed skilled trades, 40%+ disability, dry cleaners) are per employee — set pt.exempt.',
  ],
  variants: [
    variant([
      slab('0', '15000', '0'),
      slab('15000.01', '20000', '150'),
      slab('20000.01', null, '200'),
    ]),
  ],
});

const ptAssam = ptPack({
  state: 'AS',
  version: '2025.04.01',
  from: '2025-04-01',
  notes: [
    'Nil ≤₹15,000; ₹180 for ₹15,001–₹24,999; ₹208 for ₹25,000 and above. Exactly ₹25,000 falls in the ₹208 slab.',
    'Notification eCF No.169350/124 dated 1 Apr 2025 (Assam Gazette Extraordinary No.139, 2 Apr 2025) removed the old ₹150 slab.',
    'The department PDF headed "w.e.f. 15.10.2014" is stale — do not use.',
  ],
  variants: [
    variant([
      slab('0', '15000', '0'),
      slab('15000.01', '24999.99', '180'),
      slab('25000', null, '208'),
    ]),
  ],
});

const ptBihar = ptPack({
  state: 'BR',
  version: '2016.02.02',
  from: '2016-02-02',
  notes: [
    'ANNUAL slabs on income as defined under the Income-tax Act; charged from the SEPTEMBER salary (Rule 5(1)), deposited by 15 November.',
    'Nil band added by S.O. 28 dated 2 Feb 2016; annual amounts ₹1,000 / ₹2,000 / ₹2,500.',
    'Engine projects annual salary = monthly gross × 12 — other income heads and mid-year joining are not modelled here.',
    'Rule 5(4)–(6): where liability arises after September, tax is deducted from February salary — not modelled as a separate variant.',
  ],
  variants: [
    variant(
      [
        slab('0', '300000', '0'),
        slab('300000.01', '500000', '1000'),
        slab('500000.01', '1000000', '2000'),
        slab('1000000.01', null, '2500'),
      ],
      { frequency: 'ANNUAL', chargeMonths: [9], slabBasis: 'ANNUAL' },
    ),
  ],
});

const ptGujarat = ptPack({
  state: 'GJ',
  version: '2022.04.01',
  from: '2022-04-01',
  notes: [
    'Two slabs only (official rate schedule updated 27 Jun 2024): nil up to ₹12,000; ₹200 above.',
    'Exactly ₹12,000 is NIL — the official text reads "up to ₹12,000 → zero"; vendor tables saying "₹12,000 and above → ₹200" are wrong.',
    'The widely-republished 4-slab table is the pre-2022 structure and is wrong.',
    'Explanation II (proportionate reduction if employment ceases mid-month) is not automated.',
  ],
  variants: [
    variant([
      slab('0', '12000', '0'),
      slab('12000.01', null, '200'),
    ]),
  ],
});

const ptKarnataka = ptPack({
  state: 'KA',
  version: '2025.04.01',
  from: '2025-04-01',
  notes: [
    'Nil below ₹25,000/month; ₹200/month; ₹300 in FEBRUARY (annual total ₹2,500 = constitutional cap).',
    'February ₹300 inserted by Karnataka Act 33 of 2025 (notification DPAL 08 SHASANA 2025 dated 15 Apr 2025), in force 1 Apr 2025; first affected February = Feb 2026.',
    'The portal schedule PDF still shows the pre-2025 single ₹200 line — it is the 2023 text.',
    'Exempt: persons aged 60+ and specified categories (blind/deaf, ~40% disability, single child with sterilisation certificate, armed forces). Due 20th of the following month; Form 5A by 30 Apr.',
  ],
  variants: [
    variant(
      [
        slab('0', '24999.99', '0'),
        slab('25000', null, '200', '300'),
      ],
      { ageMaxYears: 60, monthOverride: { month: 2 } },
    ),
    variant([slab('0', null, '0')], { ageMinYears: 60 }),
  ],
});

const ptKerala = ptPack({
  state: 'KL',
  version: '2024.10.01',
  from: '2024-10-01',
  notes: [
    'Half-yearly slabs on half-yearly income (Apr–Sep, Oct–Mar): nil ≤₹11,999; ₹320 / ₹450 / ₹600 / ₹750 / ₹1,000 / ₹1,250.',
    'Rates revised w.e.f. 1 Oct 2024 by G.O.(Rt) No. 1149/2024/LSGD dated 27 Jun 2024.',
    'Levied by grama panchayats and municipalities/corporations (KPR Act 1994 ss.204–205K; KM Act 1994 ss.245–254). Rates are state-wide; each local body collects.',
    'Employer must recover from salary and pay before the end of August and February (s.205F(2) / s.254(2)); Rule 20 — deduct from that month and remit within 10 days; Rule 21(3) — drawing officers certify in the August and February salary bills.',
    'Liability needs 60 days in the area during the half-year — not automated; set pt.exempt where not met.',
  ],
  variants: [
    variant(
      [
        slab('0', '11999', '0'),
        slab('11999.01', '17999', '320'),
        slab('17999.01', '29999', '450'),
        slab('29999.01', '44999', '600'),
        slab('44999.01', '99999', '750'),
        slab('99999.01', '124999', '1000'),
        slab('124999.01', null, '1250'),
      ],
      { frequency: 'HALF_YEARLY', chargeMonths: [8, 2], slabBasis: 'HALF_YEARLY' },
    ),
  ],
});

const ptMadhyaPradesh = ptPack({
  state: 'MP',
  version: '2018.04.01',
  from: '2018-04-01',
  notes: [
    'ANNUAL salary slabs deducted monthly: nil ≤₹2,25,000; ₹125 × 12; ₹166 × 11 + ₹174 in the 12th month (March); ₹208 × 11 + ₹212 in March.',
    'Schedule substituted by MP Vritti Kar (Sanshodhan) Adhiniyam 2018 (Act 20 of 2018), deemed in force 1 Apr 2018.',
    'Explanation: liability is proportionately reduced if employment ceases before year-end — not automated.',
    'OPEN: notification CT-15-0001-2025 dated 31.03.2026 amends a 2011 s.6 exemption notification; content not read — verify exemption list before relying on it.',
  ],
  variants: [
    variant(
      [
        slab('0', '225000', '0'),
        slab('225000.01', '300000', '125', '125'),
        slab('300000.01', '400000', '166', '174'),
        slab('400000.01', null, '208', '212'),
      ],
      { slabBasis: 'ANNUAL', monthOverride: { month: 3 } },
    ),
  ],
});

const ptMaharashtra = ptPack({
  state: 'MH',
  version: '2023.04.01',
  from: '2023-04-01',
  notes: [
    'Men: nil ≤₹7,500; ₹175 for ₹7,501–₹10,000; ₹200 above ₹10,000, ₹300 in February (top slab only).',
    'Women: nil ≤₹25,000 (since 1 Apr 2023); ₹200 above, ₹300 in February (top slab only).',
    'Slab is tested monthly — an LOP month can move an employee down a slab.',
    'Due dates (Rule 11(3), amended by notification dated 28.02.2026): liability < ₹1,00,000 → annual return by 15 March; liability ≥ ₹1,00,000 → monthly return by the 15th of the following month.',
  ],
  variants: [
    variant(
      [
        slab('0', '7500', '0'),
        slab('7500.01', '10000', '175'),
        slab('10000.01', null, '200', '300'),
      ],
      { gender: 'MALE', monthOverride: { month: 2 } },
    ),
    variant(
      [
        slab('0', '25000', '0'),
        slab('25000.01', null, '200', '300'),
      ],
      { gender: 'FEMALE', monthOverride: { month: 2 } },
    ),
  ],
});

const ptMizoram = ptPack({
  state: 'MZ',
  version: '2024.04.01',
  from: '2024-04-01',
  notes: [
    'Monthly gross-income slabs: nil ≤₹5,000; ₹75 / ₹120 / ₹150 / ₹180 / ₹195 / ₹208.',
    'Notification No. J.17011/1/2017-TAX dated 11 Jul 2024 (supersedes the 24 May 2013 notification), effective for return period 2024-25.',
    'Where a person is covered by more than one entry, the Act computes tax on every entry subject to ₹2,500/year — the engine applies a single slab (the normal salaried case).',
  ],
  variants: [
    variant([
      slab('0', '5000', '0'),
      slab('5000.01', '8000', '75'),
      slab('8000.01', '10000', '120'),
      slab('10000.01', '12000', '150'),
      slab('12000.01', '15000', '180'),
      slab('15000.01', '20000', '195'),
      slab('20000.01', null, '208'),
    ]),
  ],
});

const ptNagaland = ptPack({
  state: 'NL',
  version: '2000.01.01',
  from: '2000-01-01',
  notes: [
    'Monthly slabs: nil <₹4,000; ₹35 (<₹5,000); ₹75 (<₹7,000); ₹110 (<₹9,000); ₹180 (<₹12,000); ₹208 (≥₹12,000).',
    'The rate sheet uses "less than" / "more than … but less than", leaving exact ₹4,000 / ₹5,000 / ₹7,000 / ₹9,000 uncovered. Tie-break encoded: the boundary rupee falls in the HIGHER band, consistent with the "highest rate where more than one entry applies" rule.',
    'Cycle (MEDIUM): public notice dated 6 Feb 2022 refers to annual registration and payment; monthly deduction is the common employer practice — confirm for the pilot tenant.',
  ],
  variants: [
    variant([
      slab('0', '3999.99', '0'),
      slab('4000', '4999.99', '35'),
      slab('5000', '6999.99', '75'),
      slab('7000', '8999.99', '110'),
      slab('9000', '11999.99', '180'),
      slab('12000', null, '208'),
    ]),
  ],
});

const ptPunjab = ptPack({
  state: 'PB',
  version: '2018.04.19',
  from: '2018-04-19',
  notes: [
    'Punjab State Development Tax Act 2018 (gazetted 19 Apr 2018): FLAT ₹200/month on persons assessable under "Income from Salaries and/or Wages" under the Income-tax Act. Not slab-based.',
    'Vendor tables showing "nil up to ₹20,833" are an inference from the income-tax exemption; the department clarification dated 13 Dec 2024 was not read — confirm whether a threshold applies.',
    'Optional ₹2,200/year lump sum (Punjab Act 10 of 2025, by 30 April) is an employer-level election — not modelled per employee.',
  ],
  variants: [variant([slab('0', null, '200')])],
});

const ptTamilNaduGcc = ptPack({
  state: 'TN',
  localBody: 'GCC',
  version: 'gcc-2024.10.01',
  from: '2024-10-01',
  notes: [
    'Greater Chennai Corporation slabs w.e.f. 1 Oct 2024, on average half-yearly income (s.117-B(2), TN Urban Local Bodies Act 1998).',
    'Official cycle: employer must remit the half-yearly amount in one lump sum BEFORE 15 September and 15 February (Form 1); the drawing officer may recover it in monthly instalments. The deduction months (Aug / Jan) are employer practice, not statute.',
    'CRITICAL: every corporation, municipality, town panchayat and village panchayat sets its own slab within the ₹1,250/half-year ceiling. This pack is GCC ONLY — other local bodies are not encoded.',
    'Exempt: armed forces and CRPF serving in the State; specified disabilities.',
  ],
  variants: [
    variant(
      [
        slab('0', '21000', '0'),
        slab('21000.01', '30000', '180'),
        slab('30000.01', '45000', '425'),
        slab('45000.01', '60000', '930'),
        slab('60000.01', '75000', '1025'),
        slab('75000.01', null, '1250'),
      ],
      { frequency: 'HALF_YEARLY', chargeMonths: [8, 1], slabBasis: 'HALF_YEARLY' },
    ),
  ],
});

const ptTelangana = ptPack({
  state: 'TG',
  version: '1987.01.01',
  from: '1987-01-01',
  notes: [
    'Nil ≤₹15,000; ₹150 for ₹15,001–₹20,000; ₹200 above ₹20,000. Annual max ₹2,400 for salaried.',
    'Telangana APPT Schedule (tgct.gov.in) read 6 Oct 2026; Exemptions: Schedule entry 39 (agriculturalists, religious duties, listed skilled trades, 40%+ disability, dry cleaners) + s.31 — set pt.exempt.',
  ],
  variants: [
    variant([
      slab('0', '15000', '0'),
      slab('15000.01', '20000', '150'),
      slab('20000.01', null, '200'),
    ]),
  ],
});

const ptTripura = ptPack({
  state: 'TR',
  version: '2018.07.25',
  from: '2018-07-25',
  notes: [
    'Monthly gross income: nil ≤₹7,500; ₹150 for ₹7,501–₹15,000; ₹208 above ₹15,000 (₹1,800 / ₹2,496 per annum).',
    'Notification F.II-1(7)-TAX/99(P-I) dated 25 Jul 2018 (Tripura Gazette 443), corrected by corrigendum dated 30 Oct 2018 (Gazette 1031); portal categories 151–153 confirm the amounts.',
    'OPEN: an alleged February 2025 amendment was not found on the department site — verify before relying on the 2018 rates.',
  ],
  variants: [
    variant([
      slab('0', '7500', '0'),
      slab('7500.01', '15000', '150'),
      slab('15000.01', null, '208'),
    ]),
  ],
});

const ptWestBengalOld = ptPack({
  state: 'WB',
  version: 'pre-2026.10',
  from: '2000-01-01',
  to: '2026-09-30',
  notes: [
    'Slabs in force through 30 Sep 2026: nil ≤₹10,000; ₹110; ₹130; ₹150; ₹200 above ₹40,000. Kept so historical periods recompute correctly.',
    'Salary months up to September 2026 use this pack; October 2026 onwards uses 2026.10.01.',
  ],
  variants: [
    variant([
      slab('0', '10000', '0'),
      slab('10000.01', '15000', '110'),
      slab('15000.01', '25000', '130'),
      slab('25000.01', '40000', '150'),
      slab('40000.01', null, '200'),
    ]),
  ],
});

const ptWestBengalNew = ptPack({
  state: 'WB',
  version: '2026.10.01',
  from: '2026-10-01',
  notes: [
    'Revised slabs w.e.f. 1 Oct 2026: nil ≤₹20,000; ₹100; ₹140; ₹170; ₹208 above ₹1,00,000.',
    'Instruments: WB Finance Act 2026 (West Ben. Act XIII of 2026); Notification 1406-F.T. dated 18 Aug 2026 (appointed date); draft Schedule 1407-F.T. dated 18 Aug 2026; final Notification 1607-F.T. dated 16 Sep 2026.',
    'Applies to "monthly salary or wages or remuneration or reward or compensation etc." — gross pay.',
    'Pay the tax for each of the first eleven months within 21 days of month-end; annual Form III by 30 April. Employees on active BSF duty exempt.',
    'The final 1607-F.T. PDF could not be downloaded from comtax.wb.gov.in — amounts read from the official draft and two government reproductions; read the gazette before go-live.',
  ],
  variants: [
    variant([
      slab('0', '20000', '0'),
      slab('20000.01', '30000', '100'),
      slab('30000.01', '50000', '140'),
      slab('50000.01', '100000', '170'),
      slab('100000.01', null, '208'),
    ]),
  ],
});

// ───────────── PT — states that do NOT levy (or repealed) ─────────────

const ptChhattisgarh = ptNone('CG', 'none', '2011-04-01', [
  'Chhattisgarh does NOT collect professional tax: notification F-10/22/2011/CT/V(22) dated 31 Mar 2011 exempts every person from all provisions w.e.f. 1 Apr 2011.',
  'The Schedule in the 1995 Act is dormant. Vendor sites publishing live CG slabs are wrong.',
]);

const ptOdisha = ptNone('OD', 'repealed.2026.04.01', '2026-04-01', [
  'Odisha repealed its professions tax w.e.f. 1 Apr 2026 (Odisha Ordinance 2 of 2026, Gazette Extraordinary 1496 dated 21 Apr 2026; Repeal Act 2026).',
  'Pre-1 Apr 2026 periods remain recoverable as arrears; the pre-repeal slabs are NOT encoded pending verification against the pre-repeal notification.',
]);

const NEVER_LEVIED_PT: [string, string][] = [
  ['AN', 'Andaman & Nicobar Islands'],
  ['AR', 'Arunachal Pradesh'],
  ['CH', 'Chandigarh'],
  ['DH', 'Dadra & Nagar Haveli and Daman & Diu'],
  ['DL', 'Delhi'],
  ['GA', 'Goa'],
  ['HR', 'Haryana'],
  ['HP', 'Himachal Pradesh'],
  ['LA', 'Ladakh'],
  ['LD', 'Lakshadweep'],
  ['RJ', 'Rajasthan'],
  ['UT', 'Uttarakhand'],
  ['UP', 'Uttar Pradesh'],
];

const ptNeverLevied: RulePack<PtPayload>[] = NEVER_LEVIED_PT.map(([code, name]) =>
  ptNone(code, 'none', '2000-01-01', [
    `${name} does not levy professional tax. PT follows the employee's work location, not the registered office.`,
  ]),
);

const ptJammuKashmir = ptNone('JK', 'none', '2005-05-10', [
  'Jammu & Kashmir: the Professions, Trades, Callings and Employment Tax Act 2005 is on the statute book, but no rate schedule or collection exists; the State Taxes Department states no PT is charged (MEDIUM-HIGH).',
]);

// ───────────────────── LWF — states that charge ─────────────────────

const lwfAndhraPradesh = lwfPack({
  state: 'AP',
  version: '2015.04.23',
  from: '2015-04-23',
  frequency: 'ANNUAL',
  chargeMonths: [12],
  employeePaise: '30',
  employerPaise: '70',
  notes: [
    '₹30 employee + ₹70 employer per year, on employees on the register as at 31 December; due 31 January with Form F (online only).',
    'AP Labour Welfare Fund Act 1987 s.10(1) as amended by AP Act 7 of 2015 (in force 23 Apr 2015); Rules 1988 r.6.',
    'No wage ceiling (supervisory limb deleted in 2015). Managerial staff, apprentices and part-time workers excluded — use lwf.exempt where applicable.',
    'OPEN: coverage threshold — G.O. annexure says "one or more", some sources say 20+; establishment-level, confirm before onboarding.',
  ],
});

const lwfChandigarh = lwfPack({
  state: 'CH',
  version: '1965.ext',
  from: '2000-01-01',
  frequency: 'MONTHLY',
  chargeMonths: ALL_MONTHS,
  employeePaise: '5',
  employerPaise: '20',
  notes: [
    '₹5 employee + ₹20 employer per month; monthly accrual, half-yearly remittance due 15 October (Apr–Sep) and 15 April (Oct–Mar).',
    'Punjab LWF Act 1965 as extended to Chandigarh. Rates and dates rest on secondary reporting of the Chandigarh Labour Department page (MEDIUM-HIGH); the Punjab 2025 Amendment Bill does not automatically extend to the UT.',
  ],
});

const lwfChhattisgarh = lwfPack({
  state: 'CG',
  version: '2012.03.21',
  from: '2012-03-21',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '15',
  employerPaise: '45',
  employerMinPerEstablishment: '1500',
  supervisoryAbove: '1600',
  notes: [
    '₹15 employee + ₹45 employer per half-year, with a MINIMUM employer contribution of ₹1,500 per establishment per half-year (applied at payroll-run level, not per employee).',
    'Chhattisgarh Shram Kalyan Nidhi Adhiniyam 1982 s.9(2) as substituted by notification F 10-1/2011/16 dated 21 Mar 2012; register on 30 Jun / 31 Dec; employee share from June/December wages; due 15 July / 15 January.',
    'Excludes managerial/administrative staff and supervisory staff drawing above ₹1,600/month; apprentices and part-timers are NOT excluded.',
  ],
});

const lwfDelhi = lwfPack({
  state: 'DL',
  version: '2004.07.13',
  from: '2004-07-13',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '0.75',
  employerPaise: '2.25',
  supervisoryAbove: '2500',
  notes: [
    '₹0.75 employee + ₹2.25 employer per SIX MONTHS — most vendor sites wrongly say per month.',
    'Bombay LWF Act 1953 as extended to Delhi (G.S.R. 1286(E), 15 Dec 1986) s.6BB; Delhi LWF Rules 1997 r.3(4). Register on 30 Jun / 31 Dec; due 15 July / 15 January; Form A by 31 July / 31 January.',
    'Excludes managerial staff and supervisory staff drawing above ₹2,500/month (notification 13 Jul 2004). Establishments with 5+ persons.',
  ],
});

const lwfGoa = lwfPack({
  state: 'GA',
  version: '2015.08.28',
  from: '2015-08-28',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '60',
  employerPaise: '180',
  supervisoryAbove: '1600',
  notes: [
    '₹60 employee + ₹180 employer per half-year (₹120 / ₹360 per year), periods Jan–Jun and Jul–Dec, due 31 July and 31 January.',
    'Goa LWF Act 1986 s.14(1) as substituted by Goa Act 9 of 2015 (gazette 28 Aug 2015). The Board web page and most vendor tables show ₹10/₹30 per half-year — the Act controls; confirm what the Board actually collects.',
    'Deduction months assumed June/December; the Act fixes the half-year periods, not the wage month — confirm.',
  ],
});

const lwfGujarat = lwfPack({
  state: 'GJ',
  version: '2005.06.06',
  from: '2000-01-01',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '6',
  employerPaise: '12',
  supervisoryAbove: '3500',
  notes: [
    '₹6 employee + ₹12 employer per half-year; register on 30 Jun / 31 Dec; payment before 15 July / 15 January; Form A-1 by 31 July / 31 January.',
    'Bombay LWF Act 1953 as applied in Gujarat (Gujarat Act 5 of 2005) s.6B; Labour Welfare Fund (Gujarat) Rules 1962 r.3B.',
    'Figures rest on the Board Form A-1; the s.6B(2) proviso notification raising ₹3 → ₹6 could not be traced — do not cite a notification number.',
    'Excludes managerial staff and supervisory staff drawing above ₹3,500/month; coverage: factories, tramway/motor omnibus, establishments under the Bombay S&E Act with 10+ persons.',
  ],
});

const lwfHaryana2025 = lwfPack({
  state: 'HR',
  version: '2025.01.01',
  from: '2025-01-01',
  to: '2025-12-31',
  frequency: 'MONTHLY',
  chargeMonths: ALL_MONTHS,
  employeeRate: '0.002',
  employeeCap: '34',
  employerRate: '0.004',
  employerCap: '68',
  notes: [
    '0.2% of monthly salary/wages/any remuneration, capped at ₹34/month for 2025; employer twice the employee share (max ₹68).',
    'Punjab LWF Act 1965 as applicable to Haryana, s.9A. Based on the 2026 notification (₹35 from 1 Jan 2026) which notes ₹34 for 2025 and ₹31 for 2023.',
  ],
});

const lwfHaryana2026 = lwfPack({
  state: 'HR',
  version: '2026.01.01',
  from: '2026-01-01',
  frequency: 'MONTHLY',
  chargeMonths: ALL_MONTHS,
  employeeRate: '0.002',
  employeeCap: '35',
  employerRate: '0.004',
  employerCap: '70',
  notes: [
    '0.2% of monthly salary/wages/any remuneration capped at ₹35/month (w.e.f. 1 Jan 2026); employer twice the employee share (max ₹70).',
    'HLWB notification HLWB/REV/2026/3436 dated 8 May 2026 (Haryana Gazette 11 May 2026). Monthly accrual; deposit by 31 December each year (online).',
    'No managerial or supervisory exclusion. Rate share rounded to the nearest rupee, then capped (house rule).',
    'Coverage: factories and shops/commercial establishments with 10+ employees (per secondary source, not re-verified).',
  ],
});

const lwfKarnataka = lwfPack({
  state: 'KA',
  version: '2026.01.07',
  from: '2026-01-07',
  frequency: 'ANNUAL',
  chargeMonths: [12],
  employeePaise: '50',
  employerPaise: '100',
  notes: [
    '₹50 employee + ₹100 employer per year, deducted from December wages, due 15 January with Form D (online).',
    'Karnataka LWF Act 1965 s.7A; coverage threshold lowered from "more than 50" to 10+ persons w.e.f. 7 Jan 2026 (Karnataka Act 5 of 2026) — establishment-level, configure per tenant.',
    'No managerial or supervisory exclusion.',
    'OPEN: due date conflict (15 January vs 30 April 2026 for newly covered employers) — confirm.',
  ],
});

const lwfKerala = lwfPack({
  state: 'KL',
  version: '2020.01.16',
  from: '2020-01-16',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '45',
  employerPaise: '45',
  notes: [
    '₹45 employee + ₹45 employer per half-year (register on 30 Jun / 31 Dec; due 15 Jul / 15 Jan with Form A).',
    'Kerala Labour Welfare Fund Act 1975 s.15(1) as amended by the Kerala LWF (Amendment) Act 2021 (deemed in force 16 Jan 2020); Rules 1977 r.11.',
    'UNUSUAL — Rule 11(1): the employee share is recovered from wages OTHER THAN the June/December wages. The engine charges both shares in the register month (June/December) because it models a single charge month per pack; the actual employee deduction month may be the adjacent month in practice — confirm per employer payroll calendar.',
    'Coverage: factories, plantations, motor transport and establishments under s.2(f)(v). Managerial staff, apprentices and part-time workers excluded; supervisory wage limb deleted in 1994.',
    'NOT MODELLED: Kerala Shops and Commercial Establishments Workers Welfare Fund (Act 24 of 2006) — ₹50 member + ₹50 employer per month for shops/CEs under the Kerala S&E Act 1960. Separate fund, establishment-type specific; the engine holds one LWF pack per state, so it is not encoded here.',
    'OPEN: the Kerala LWF (Amendment) Act 2021 is deemed in force 16 Jan 2020; pre-amendment rates and any earlier notification window are not encoded (not verified in the research pack).',
  ],
});

const lwfMadhyaPradeshOld = lwfPack({
  state: 'MP',
  version: 'pre-2026.01.30',
  from: '2000-01-01',
  to: '2026-01-29',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '10',
  employerPaise: '30',
  employerMinPerEstablishment: '1500',
  supervisoryAbove: '1600',
  notes: [
    '₹10 employee + ₹30 employer per half-year, minimum ₹1,500 per establishment per half-year (pre-30 Jan 2026 rates, kept for historical periods).',
  ],
});

const lwfMadhyaPradesh = lwfPack({
  state: 'MP',
  version: '2026.01.30',
  from: '2026-01-30',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '10',
  employerPaise: '50',
  employerMinPerEstablishment: '2500',
  supervisoryAbove: '1600',
  notes: [
    '₹10 employee + ₹50 employer per half-year, with a MINIMUM employer contribution of ₹2,500 per establishment per half-year (applied at payroll-run level, not per employee).',
    'MP Shram Kalyan Nidhi Adhiniyam 1982 s.9(2) as amended by notification F. LAB-8-0003-2025-Sec-1-XVI(LAB) dated 28 Jan 2026 (MP Rajpatra 30 Jan 2026): employer share ₹30 → ₹50, floor ₹1,500 → ₹2,500.',
    'Register on 30 Jun / 31 Dec; due 15 July / 15 January with Form "क". Excludes managerial/administrative staff and supervisory staff drawing above ₹1,600/month.',
  ],
});

const lwfMaharashtra = lwfPack({
  state: 'MH',
  version: '2024.03.18',
  from: '2024-03-18',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '25',
  employerPaise: '75',
  supervisoryAbove: '3500',
  notes: [
    '₹25 employee + ₹75 employer per half-year (register 30 Jun / 31 Dec; employee share from June/December wages; due 15 July / 15 January).',
    'Maharashtra LWF Act 1953 s.6BB(2) as substituted by Maharashtra Act 25 of 2024 (gazette 18 Mar 2024).',
    'Excludes managerial staff, supervisory staff drawing above ₹3,500/month, and apprentices (expressly excluded). Establishments with 5+ persons.',
  ],
});

const lwfOdisha = lwfPack({
  state: 'OD',
  version: '2016.01.28',
  from: '2016-01-28',
  frequency: 'ANNUAL',
  chargeMonths: [12],
  employeePaise: '20',
  employerPaise: '40',
  notes: [
    '₹20 employee + ₹40 employer per year (Odisha LWF Act 2005 s.10; Rules 2015 r.6, SRO 73/2016, gazette 28 Jan 2016).',
    'TIMING FLAG: r.6(1) fixes an annual amount while r.6(2) requires two half-yearly payments keyed to the 30 June / 31 December registers, yet no official per-instalment amount exists (₹10/₹20 is the practical reading). Encoded as one December deduction — the annual total is exact; confirm the split with the Board.',
    'Excludes managerial staff, apprentices and part-time workers. Coverage: all factories and motor transport; shops/commercial establishments/societies/trusts with 20+ persons.',
  ],
});

const lwfPunjab = lwfPack({
  state: 'PB',
  version: '2014.01.01',
  from: '2014-01-01',
  frequency: 'MONTHLY',
  chargeMonths: ALL_MONTHS,
  employeePaise: '5',
  employerPaise: '20',
  notes: [
    '₹5 employee + ₹20 employer per month (employee must be on the register on the last working day of the month); half-yearly remittance due 15 October (Apr–Sep) and 15 April (Oct–Mar).',
    'Punjab LWF Act 1965 s.9-A as amended by Act 32 of 2014 (₹2/₹4 by Act 23 of 2011; ₹5/₹20 by Act 32 of 2014 — exact commencement not traced; encoded from 1 Jan 2014).',
    'PENDING BILL: Bill 15-PLA-2025 (₹10/₹40) passed July 2025 but gazette publication is not confirmed — keep ₹5/₹20 until notified.',
    'No managerial or supervisory exclusion. Coverage: factories, motor omnibus, other establishments with more than 20 persons.',
  ],
});

const lwfTamilNadu = lwfPack({
  state: 'TN',
  version: '2022.12.02',
  from: '2022-12-02',
  frequency: 'ANNUAL',
  chargeMonths: [12],
  employeePaise: '20',
  employerPaise: '40',
  supervisoryAbove: '15000',
  notes: [
    '₹20 employee + ₹40 employer per year, deducted ONLY from December wages; due 31 January with Form A (G.O.(Ms) No. 161 dated 2 Dec 2022).',
    'TN LWF Act 1972 s.15; Rules 1973 r.11-A as amended; register as at 31 December (leavers with ≥30 days also contribute, from last wages).',
    'Supervisory staff drawing above ₹15,000/month excluded (Act 8 of 2018, w.e.f. 14 Mar 2018) — NOT ₹3,500.',
    'The official lwb.tn.gov.in page still shows the pre-2022 ₹10/₹20 rates — trust the Gazette. Establishments with 5+ persons.',
  ],
});

const lwfTelangana = lwfPack({
  state: 'TG',
  version: '1987.01.01',
  from: '1987-01-01',
  frequency: 'ANNUAL',
  chargeMonths: [12],
  employeePaise: '2',
  employerPaise: '5',
  supervisoryAbove: '1600',
  notes: [
    '₹2 employee + ₹5 employer per year, on the 31 December position; due 31 January with Form F.',
    'Telangana LWF Act 1987 s.10(1) (AP Act 34 of 1987 as adapted by G.O.Ms.No.6 dated 1 Feb 2016); Rules 1988 r.6.',
    'Excludes managerial staff, supervisory staff above ₹1,600/month, apprentices and part-time workers.',
  ],
});

const lwfWestBengalOld = lwfPack({
  state: 'WB',
  version: 'pre-2024.01.01',
  from: '2000-01-01',
  to: '2023-12-31',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '3',
  employerPaise: '15',
  supervisoryAbove: '1600',
  notes: ['₹3 employee + ₹15 employer per half-year (pre-1 Jan 2024, kept for historical periods).'],
});

const lwfWestBengal = lwfPack({
  state: 'WB',
  version: '2024.01.01',
  from: '2024-01-01',
  frequency: 'HALF_YEARLY',
  chargeMonths: [6, 12],
  employeePaise: '3',
  employerPaise: '30',
  supervisoryAbove: '1600',
  notes: [
    '₹3 employee + ₹30 employer per half-year — employer share raised from ₹15 to ₹30 w.e.f. 1 Jan 2024 by notification Labr/576641/2024 dated 19 Nov 2024 (Kolkata Gazette 2 Dec 2024). Several vendor tables still show ₹15.',
    'WB LWF Act 1974 s.9(2); register on 30 Jun / 31 Dec; due 15 July / 15 January.',
    'Excludes managerial staff and supervisory staff above ₹1,600/month; a 2023 Act raising that threshold to ₹10,000 has no traced commencement, so ₹1,600 remains encoded.',
  ],
});

// ───────────────────── LWF — states with no deduction ─────────────────────

const NO_LWF_STATES: [string, string][] = [
  ['AN', 'Andaman & Nicobar Islands'],
  ['AR', 'Arunachal Pradesh'],
  ['AS', 'Assam (the Assam Tea Plantations Employees Welfare Fund Act 1959 is a plantations-sector fund, not a general LWF)'],
  ['BR', 'Bihar'],
  ['DH', 'Dadra & Nagar Haveli and Daman & Diu'],
  ['HP', 'Himachal Pradesh'],
  ['JK', 'Jammu & Kashmir'],
  ['JH', 'Jharkhand'],
  ['LA', 'Ladakh'],
  ['LD', 'Lakshadweep'],
  ['MN', 'Manipur'],
  ['ML', 'Meghalaya'],
  ['MZ', 'Mizoram'],
  ['NL', 'Nagaland'],
  ['PY', 'Puducherry'],
  ['RJ', 'Rajasthan'],
  ['SK', 'Sikkim'],
  ['TR', 'Tripura'],
];

const lwfNoFund: RulePack<LwfPayload>[] = NO_LWF_STATES.map(([code, name]) =>
  lwfNone(code, [`No Labour Welfare Fund deduction in ${name} — no LWF Act.`]),
);

const lwfUttarPradesh = lwfNone('UP', [
  'Uttar Pradesh: the UP Labour Welfare Fund Act 1965 exists but has NO charging/contribution section — the fund is built from fines, unpaid accumulations and grants. No payroll deduction.',
]);

const lwfUttarakhand = lwfNone('UT', [
  'Uttarakhand: the Labour Welfare Fund Act has NO charging/contribution section — no payroll deduction.',
]);

// ───────────────────────── exports ─────────────────────────

export const STATE_PT_PACKS: RulePack<PtPayload>[] = [
  ptAndhraPradesh,
  ptAssam,
  ptBihar,
  ptChhattisgarh,
  ptGujarat,
  ptKarnataka,
  ptKerala,
  ptMadhyaPradesh,
  ptMaharashtra,
  ptMizoram,
  ptNagaland,
  ptOdisha,
  ptPunjab,
  ptTamilNaduGcc,
  ptTelangana,
  ptTripura,
  ptWestBengalOld,
  ptWestBengalNew,
  ptJammuKashmir,
  ...ptNeverLevied,
];

export const STATE_LWF_PACKS: RulePack<LwfPayload>[] = [
  lwfAndhraPradesh,
  lwfChandigarh,
  lwfChhattisgarh,
  lwfDelhi,
  lwfGoa,
  lwfGujarat,
  lwfHaryana2025,
  lwfHaryana2026,
  lwfKarnataka,
  lwfKerala,
  lwfMadhyaPradeshOld,
  lwfMadhyaPradesh,
  lwfMaharashtra,
  lwfOdisha,
  lwfPunjab,
  lwfTamilNadu,
  lwfTelangana,
  lwfWestBengalOld,
  lwfWestBengal,
  lwfUttarPradesh,
  lwfUttarakhand,
  ...lwfNoFund,
];

/**
 * States deliberately NOT encoded (do not guess — see docs/ALGORITHMS.md):
 *  PT  — Meghalaya (no notified rates), Sikkim (₹50 vs ₹150 gazette anomaly +
 *        notified-classes proviso), Puducherry (municipal maxima only),
 *        Manipur (31 Mar vs 30 Sep cycle conflict), Jharkhand (monthly
 *        instalment mechanics unverified), Tamil Nadu outside GCC (each local
 *        body sets its own slab).
 *  LWF — Kerala Shops & CE Workers Welfare Fund (Act 24 of 2006) is a separate
 *        monthly fund for shops/CEs and is not modelled (one LWF pack per state).
 * A payroll for an employee in one of these states throws RulePackError.
 */
