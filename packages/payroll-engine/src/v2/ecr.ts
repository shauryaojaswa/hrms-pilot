/**
 * Pure ECR builder + cross-field validator (ECR 2.0 field rules + Q7 2026 ceiling update)
 * and EPFO Re-engineered ECR (Re-ECR v3.0 official manual) Regular / Supplementary / Revised
 * member-set planner. Never contacts the portal; output status stays UNVERIFIED.
 */
import { roundHalfUpDiv } from './rational.js';
import { daysInMonthOf } from './civil.js';

export interface EcrMemberInput {
  uan: string | null;
  fullName: string;
  employeeCode: string;
  grossWagesPaise: bigint;        // total emoluments for month (field 3 source)
  epfWagesPaise: bigint;          // uncapped/segment-summed EPF wage base BEFORE rounding? -> pass exact segment-summed paise wage base
  epsWagesPaise: bigint;
  edliWagesPaise: bigint;
  eeSharePaise: bigint;           // statutory EE share remitted (PF_EMPLOYEE, plus VPF if config includes VPF)
  vpfPaise: bigint;
  epsSharePaise: bigint;          // PF_EMPLOYER_EPS
  erEpfSharePaise: bigint;        // PF_EMPLOYER_EPF (ER_total - EPS)
  edliContributionPaise: bigint;
  epfAdminPaise: bigint;
  ncpDays: number;                // whole non-contributory days in service (0..daysInMonth)
  serviceDaysInMonth: number;     // days in service during wage month
  epfExemptMember: boolean;       // individually exempted from EPF
  epsMember: boolean;             // is EPS member
  edliExemptMember: boolean;      // individually exempted from EDLI
}

export interface EcrOptions {
  wageMonthIso: string;           // any date inside wage month e.g. '2026-09-01' (YYYY-MM-DD)
  edliCeilingRupee: bigint;       // 25000 after 17 Sep 2026; 15000 before — pass monthly relevant cap or max cap for ECR display (segment-summed edliWages preferred)
  includeVpfInEeField: boolean;   // EPFO field 7 practice includes VPF (default true)
  establishmentPensionExempt: boolean; // exempted under EPS scheme (affects nothing in member lines except trace)
  edliEstablishmentExempt: boolean;
  epfEstablishmentExempt: boolean;     // exempted under EPF scheme (A/c 2 admin vs inspection note)
  epfAdminRatePpm: bigint;             // 5000 (0.50%)
  inspectionChargePaiseManual?: bigint; // A/c 2 inspection for exempt establishments (0 by default, manual input for non-exempt)
  inspectionChargeForNonExemptPaise?: bigint; // default 0 (inspection levy subsumed in 0.5% admin unless specified)
}

export interface EcrIssue {
  employeeCode: string;
  code: string;
  message: string;
}

export interface EcrBuildResult {
  fileName: string;
  content: string;
  memberCount: number;
  issues: EcrIssue[];
  warnings: EcrIssue[];
  epfoChallanSummary: {
    /** For Re-ECR Regular Full Payment the portal computes account-wise dues automatically after Approve;
     *  values below are reconciliation references, NOT mandatory manual fields under Re-ECR full payment. */
    reconciliationOnly: true;
    totalEdliContributionPaise: bigint;
    totalEpfAdminChargesPaise: bigint;
    totalEpfInspectionChargesPaise: bigint;
    totalEdliAdminChargesPaise: bigint;
    totalEdliInspectionChargesPaise: bigint;
    totalEmployeesDuringMonth: number;
    numberOfExcludedEmployees: number;
    grossWagesOfExcludedEmployeesPaise: bigint;
    totalAccount1Paise: bigint;
    totalAccount10Paise: bigint;
  };
  verification: {
    status: 'UNVERIFIED';
    portalUploadTested: boolean;
    note: string;
  };
}

function checkNoDelimiter(text: string, fieldLabel: string, issues: EcrIssue[], employeeCode: string): void {
  if (text.includes('#~#')) {
    issues.push({ employeeCode, code: 'ECR_DELIMITER_IN_NAME_OR_TEXT', message: `${fieldLabel} contains reserved ECR delimiter #~#` });
  }
  if (/[\r\n]/.test(text)) {
    issues.push({ employeeCode, code: 'ECR_NEWLINE_IN_TEXT', message: `${fieldLabel} contains CR/LF newline` });
  }
  // control characters other than tab (none expected in name)
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) {
    issues.push({ employeeCode, code: 'ECR_CONTROL_CHAR_IN_TEXT', message: `${fieldLabel} contains control characters` });
  }
}

export function paiseToRupeeHalfUp(paiseAmount: bigint): bigint {
  if (paiseAmount < 0n) throw new Error(`Negative money not permitted in ECR: ${paiseAmount}`);
  return roundHalfUpDiv(paiseAmount, 100n);
}

/**
 * Builds an 11-field `#~#` ECR text or throws/returns issues when any cross-field rule fails.
 * Fail-closed: content is '' whenever issues.length > 0 so callers can never emit a corrupt ECR.
 */
export function buildAndValidateEcr(members: readonly EcrMemberInput[], opts: EcrOptions): EcrBuildResult {
  const issues: EcrIssue[] = [];
  const warnings: EcrIssue[] = [];
  const monthDays = daysInMonthOf(opts.wageMonthIso);
  const seenUans = new Set<string>();
  const seenCodes = new Set<string>();

  let totEdli = 0n, totAdmin = 0n, totEps = 0n, totErEpf = 0n, totEe = 0n;
  let excludedCount = 0;
  let excludedGross = 0n;

  const isExcluded = (m: EcrMemberInput) => m.epfExemptMember || m.epfWagesPaise === 0n;

  for (const m of members) {
    checkNoDelimiter(m.fullName, 'fullName', issues, m.employeeCode);
    if (seenCodes.has(m.employeeCode)) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_DUPLICATE_EMPLOYEE_CODE', message: `Duplicate employeeCode ${m.employeeCode}` });
    }
    seenCodes.add(m.employeeCode);

    if (isExcluded(m) && m.grossWagesPaise === 0n) {
      // Employee earned no wage at all during month -> not a contributing member in regular ECR unless reported with 0 wage & full NCP per portal rules.
      if (!m.epfExemptMember) {
        warnings.push({ employeeCode: m.employeeCode, code: 'ECR_ZERO_WAGE_MEMBER_INCLUDED', message: 'Member has zero wages and is included in ECR with NCP = full month days (verify portal policy)' });
      }
      excludedCount += 1;
      excludedGross += m.grossWagesPaise;
    }

    const contributing = !m.epfExemptMember && (m.epfWagesPaise > 0n || m.eeSharePaise > 0n || m.edliContributionPaise > 0n);
    if (contributing) {
      if (!m.uan || !/^\d{12}$/.test(m.uan)) {
        issues.push({ employeeCode: m.employeeCode, code: 'ECR_UAN_INVALID_OR_MISSING', message: `Contributing member must have 12-digit numeric UAN, got "${m.uan ?? ''}"` });
      } else if (seenUans.has(m.uan)) {
        issues.push({ employeeCode: m.employeeCode, code: 'ECR_DUPLICATE_UAN', message: `Duplicate UAN ${m.uan} in same ECR file` });
      } else {
        seenUans.add(m.uan);
      }
    }

    const gross = paiseToRupeeHalfUp(m.grossWagesPaise);
    const epfW = paiseToRupeeHalfUp(m.epfWagesPaise);
    const epsW = paiseToRupeeHalfUp(m.epsWagesPaise);
    const edliW = paiseToRupeeHalfUp(m.edliWagesPaise);
    const ee = paiseToRupeeHalfUp(m.eeSharePaise + (opts.includeVpfInEeField ? m.vpfPaise : 0n));
    const eps = paiseToRupeeHalfUp(m.epsSharePaise);
    const erEpf = paiseToRupeeHalfUp(m.erEpfSharePaise);

    // Cross-field rules (ECR 2.0 official validations, whole-rupee domain after conversion)
    if (epfW > gross) issues.push({ employeeCode: m.employeeCode, code: 'ECR_EPF_GT_GROSS', message: `EPF wages ${epfW} > gross wages ${gross}` });
    if (epfW === 0n && gross > 0n) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_ZERO_EPF_WAGE_WITH_POSITIVE_GROSS', message: `EPF wages is 0 but gross wages is ${gross} (ECR 2.0 field 4 forbids 0 EPF wages when employee earned wage)` });
    }
    if (epsW > epfW) issues.push({ employeeCode: m.employeeCode, code: 'ECR_EPS_GT_EPF_WAGE', message: `EPS wages ${epsW} > EPF wages ${epfW}` });
    if (edliW > epfW && !opts.edliEstablishmentExempt) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_EDLI_GT_EPF_WAGE', message: `EDLI wages ${edliW} > EPF wages ${epfW}` });
    }
    if (!opts.edliEstablishmentExempt && !m.edliExemptMember) {
      const expectedEdliW = epfW < opts.edliCeilingRupee ? epfW : opts.edliCeilingRupee;
      if (edliW !== expectedEdliW) {
        // For Sept 2026 straddle, edliW may be segment-summed (< monthly max ceiling but >= prorated minimum) — allow <= min(epfW, ceil) and flag info warning
        if (edliW < epfW && epfW <= opts.edliCeilingRupee) {
          warnings.push({ employeeCode: m.employeeCode, code: 'ECR_EDLI_BELOW_EPF_STRADDLE', message: `EDLI wages ${edliW} < EPF wages ${epfW} — verify Sept 2026 straddle proration on portal` });
        } else if (edliW !== expectedEdliW) {
          issues.push({ employeeCode: m.employeeCode, code: 'ECR_EDLI_WAGE_MISMATCH', message: `EDLI wages ${edliW} != expected ${expectedEdliW} (= min(EPF wages, ceiling))` });
        }
      }
    }
    if (ee > gross) issues.push({ employeeCode: m.employeeCode, code: 'ECR_EE_GT_GROSS', message: `EE share ${ee} > gross wages ${gross}` });

    const maxEpsByRate = roundHalfUpDiv(epsW * 833n, 10_000n);
    if (eps > maxEpsByRate) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_EPS_EXCEEDS_8_33_OF_EPS_WAGES', message: `EPS contribution ${eps} > rounded 8.33% of EPS wages ${maxEpsByRate}` });
    }
    if (!m.epsMember && (eps > 0n || epsW > 0n)) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_NON_EPS_MEMBER_HAS_EPS', message: `Non-EPS member has EPS contribution ${eps} or EPS wages ${epsW}` });
    }
    if (m.epsMember && epfW > 0n && epsW === 0n) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_EPS_MEMBER_ZERO_EPS_WAGE', message: `EPS member has EPF wages ${epfW} but EPS wages 0` });
    }

    // NCP whole integer, 0..monthDays, no half day, and epfW==0 -> ncp == monthDays for non-earning member
    if (!Number.isInteger(m.ncpDays) || m.ncpDays < 0 || m.ncpDays > monthDays) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_NCP_INVALID', message: `NCP days ${m.ncpDays} must be whole integer in [0, ${monthDays}] (half-day NCP not permitted)` });
    }
    if (epfW === 0n && m.ncpDays !== monthDays && contributing) {
      issues.push({ employeeCode: m.employeeCode, code: 'ECR_ZERO_WAGE_NCP_NOT_FULL_MONTH', message: `EPF wages 0 requires NCP = month days ${monthDays}, got ${m.ncpDays}` });
    }

    totEdli += paiseToRupeeHalfUp(m.edliContributionPaise);
    totAdmin += paiseToRupeeHalfUp(m.epfAdminPaise);
    totEps += eps; totErEpf += erEpf; totEe += ee;
  }

  // Build rows: EPF-exempt members with no contribution are omitted from the contribution ECR file.
  const fileMembers = members.filter((m) => !(m.epfExemptMember && m.eeSharePaise === 0n && m.epsSharePaise === 0n));
  const lines = fileMembers.map((m) => [
    m.uan ?? '',
    m.fullName,
    String(paiseToRupeeHalfUp(m.grossWagesPaise)),
    String(paiseToRupeeHalfUp(m.epfWagesPaise)),
    String(paiseToRupeeHalfUp(m.epsWagesPaise)),
    String(paiseToRupeeHalfUp(m.edliWagesPaise)),
    String(paiseToRupeeHalfUp(m.eeSharePaise + (opts.includeVpfInEeField ? m.vpfPaise : 0n))),
    String(paiseToRupeeHalfUp(m.epsSharePaise)),
    String(paiseToRupeeHalfUp(m.erEpfSharePaise)),
    String(m.ncpDays),
    '0', // refund of advances — always 0 until an explicit advance-refund ledger exists
  ].join('#~#'));

  const epfoChallanSummary = {
    reconciliationOnly: true as const,
    totalEdliContributionPaise: opts.edliEstablishmentExempt ? 0n : totEdli * 100n,
    totalEpfAdminChargesPaise: opts.epfEstablishmentExempt ? 0n : totAdmin * 100n,
    totalEpfInspectionChargesPaise: (opts.epfEstablishmentExempt ? (opts.inspectionChargePaiseManual ?? 0n) : (opts.inspectionChargeForNonExemptPaise ?? 0n)),
    totalEdliAdminChargesPaise: 0n, // EDLI admin waived w.e.f. 1 Apr 2017
    totalEdliInspectionChargesPaise: 0n,
    totalEmployeesDuringMonth: members.filter((m) => m.serviceDaysInMonth > 0).length,
    numberOfExcludedEmployees: excludedCount,
    grossWagesOfExcludedEmployeesPaise: excludedGross,
    totalAccount1Paise: (totEe + totErEpf) * 100n,
    totalAccount10Paise: totEps * 100n,
  };
  const periodLabel = opts.wageMonthIso.slice(0, 7);
  return {
    fileName: `ecr_${periodLabel}.txt`,
    content: issues.length === 0 ? `${lines.join('\n')}\n` : '',
    memberCount: fileMembers.length,
    issues,
    warnings,
    epfoChallanSummary,
    verification: {
      status: 'UNVERIFIED',
      portalUploadTested: false,
      note: 'Local schema/cross-field checks only. Not validated on EPFO Re-ECR portal; bank_payment=false; human CA/owner upload verification required.',
    },
  };
}

/**
 * EPFO Re-engineered ECR (official User Manual Re-ECR v3.0) member-set planner:
 *  - REGULAR: all eligible active members of month (subject to 4-month relaxation note).
 *  - SUPPLEMENTARY: ONLY members whose UAN was NOT in any already-filed return for this wage month.
 *  - REVISED: ONLY explicitly targeted UANs whose filed values differ; requires approved Regular Return
 *    and no in-process return and no payment process initialized (for downward revisions).
 * Never guesses on EPFO portal state: caller passes observed portal state facts explicitly.
 */
export interface PriorEcrRecord {
  uan: string;
  fingerprintFields: readonly string[]; // canonical string fields [gross, epfW, epsW, edliW, ee, eps, erEpf, ncp]
}

export function planReEcrUpload(args: {
  returnType: 'REGULAR' | 'SUPPLEMENTARY' | 'REVISED';
  currentRows: readonly { uan: string; fingerprintFields: readonly string[] }[];
  priorApprovedRecords: readonly PriorEcrRecord[]; // union of UANs already filed in approved Regular/Supplementary/Revised returns for this wage month
  approvedRegularExists: boolean;
  otherReturnInProcess: boolean;
  paymentProcessInitialized: boolean;
  requestedTargetUansForRevision?: readonly string[]; // for REVISED: explicit subset requested (defaults to all modified)
}): {
  selectedUans: string[];
  addedUans: string[];
  modifiedUans: string[];
  removedFromRegularUans: string[];
  blockers: string[];
} {
  const blockers: string[] = [];
  // Fingerprint contract: 8 ECR economic fields [gross, epfW, epsW, edliW, ee, eps, erEpf, ncp] as integer strings.
  const assertFp = (fp: readonly string[], uan: string) => {
    if (!Array.isArray(fp) || fp.length !== 8 || fp.some((v) => !/^\d+$/.test(v))) {
      throw new Error(`ECR_FINGERPRINT_MALFORMED: UAN ${uan} fingerprint must have 8 non-negative integer string fields`);
    }
  };
  for (const r of args.currentRows) assertFp(r.fingerprintFields, r.uan);
  for (const p of args.priorApprovedRecords) assertFp(p.fingerprintFields, p.uan);
  const priorMap = new Map<string, readonly string[]>();
  for (const p of args.priorApprovedRecords) priorMap.set(p.uan, p.fingerprintFields);
  const priorUans = new Set(priorMap.keys());
  const currentUans = new Set(args.currentRows.map((r) => r.uan));
  const currentMap = new Map(args.currentRows.map((r) => [r.uan, r.fingerprintFields]));

  const addedUans = args.currentRows.filter((r) => !priorUans.has(r.uan)).map((r) => r.uan).sort();
  const modifiedUans: string[] = [];
  for (const r of args.currentRows) {
    const prev = priorMap.get(r.uan);
    if (!prev) continue;
    if (prev.length !== r.fingerprintFields.length || prev.some((v, i) => v !== r.fingerprintFields[i])) modifiedUans.push(r.uan);
  }
  modifiedUans.sort();
  const removedFromRegularUans = [...priorUans].filter((u) => !currentUans.has(u)).sort();

  let selectedUans: string[] = [];
  if (args.returnType === 'REGULAR') {
    if (args.otherReturnInProcess) blockers.push('RE_ECR_OTHER_RETURN_IN_PROCESS');
    selectedUans = args.currentRows.map((r) => r.uan).sort();
  } else if (args.returnType === 'SUPPLEMENTARY') {
    if (!args.approvedRegularExists) blockers.push('RE_ECR_SUPPLEMENTARY_REQUIRES_APPROVED_REGULAR');
    if (args.otherReturnInProcess) blockers.push('RE_ECR_SUPPLEMENTARY_BLOCKED_WHILE_OTHER_RETURN_IN_PROCESS');
    selectedUans = addedUans; // strictly only newly added UANs never present in prior approved returns
  } else {
    if (!args.approvedRegularExists) blockers.push('RE_ECR_REVISED_REQUIRES_APPROVED_REGULAR');
    if (args.otherReturnInProcess) blockers.push('RE_ECR_REVISED_BLOCKED_WHILE_OTHER_RETURN_IN_PROCESS');
    const targets = args.requestedTargetUansForRevision
      ? [...new Set(args.requestedTargetUansForRevision)].sort()
      : modifiedUans;
    for (const u of targets) {
      if (!priorUans.has(u)) {
        blockers.push(`RE_ECR_REVISED_UAN_NOT_PREVIOUSLY_FILED:${u}`);
      } else if (!currentUans.has(u)) {
        blockers.push(`RE_ECR_REVISED_UAN_ABSENT_IN_CURRENT_RUN:${u}`);
      }
    }
    selectedUans = targets.filter((u) => priorUans.has(u) && currentUans.has(u));
    // Downward revision lock: if any selected target's wage/EE decreased and payment process initialized -> block.
    const anyDownward = selectedUans.some((u) => {
      const prev = priorMap.get(u)!;
      const cur = currentMap.get(u)!;
      // compare gross & EPF wage columns (indices 0, 1)
      return BigInt(cur[0]!) < BigInt(prev[0]!) || BigInt(cur[1]!) < BigInt(prev[1]!) || BigInt(cur[4]!) < BigInt(prev[4]!);
    });
    if (args.paymentProcessInitialized) {
      if (anyDownward) {
        blockers.push('RE_ECR_DOWNWARD_REVISION_AFTER_PAYMENT_INITIALIZED_BLOCKED');
      } else {
        blockers.push('RE_ECR_REVISED_PAYMENT_PROCESS_INITIALIZED_PORTAL_RULE_VERIFY');
      }
    }
  }
  return { selectedUans, addedUans, modifiedUans, removedFromRegularUans, blockers };
}
