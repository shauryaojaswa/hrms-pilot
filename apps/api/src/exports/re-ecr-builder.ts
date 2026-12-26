/**
 * Re-engineered ECR (EPFO Re-ECR User Manual v3.0) planner & file builder (F-32/F-18).
 *
 * Pure function: builds and cross-validates the 11-field ECR first (fail closed
 * via buildEcrExport -> buildAndValidateEcr), derives the 8-field economic
 * fingerprint [gross, epfW, epsW, edliW, ee, eps, erEpf, ncp] from those exact
 * whole-rupee fields, plans Regular / Supplementary / Revised member sets with
 * `planReEcrUpload`, and returns ONLY the planned rows.
 *
 * Portal state is NEVER guessed: prior approved records and return-in-process /
 * payment-process flags are supplied by the operator/portal observation
 * (`ecr_filing_records` records what an operator recorded as filed; output is
 * still `UNVERIFIED` until a human checks the EPFO portal).
 */
import { planReEcrUpload, type PriorEcrRecord } from '@hrms/payroll-engine';
import type { ExportFile, ExportRun } from './exports.types.js';
import { StatutoryExportValidationError, buildEcrExport } from './export-builders.js';
import { ECR_DELIMITER } from './export-builders.js';

export interface ReEcrPlanOptions {
  returnType: 'REGULAR' | 'SUPPLEMENTARY' | 'REVISED';
  priorApprovedRecords: readonly PriorEcrRecord[];
  approvedRegularExists: boolean;
  otherReturnInProcess: boolean;
  paymentProcessInitialized: boolean;
  requestedTargetUans?: readonly string[];
}

export interface ReEcrBuildResult {
  plan: ReturnType<typeof planReEcrUpload>;
  file: ExportFile;
}

export function parseEcrContentToFingerprints(content: string): {
  uan: string;
  line: string;
  fingerprintFields: string[];
}[] {
  const out: Array<{ uan: string; line: string; fingerprintFields: string[] }> = [];
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.length === 0) continue;
    const f = line.split(ECR_DELIMITER);
    if (f.length !== 11) {
      throw new Error(`ECR internal invariant broken: expected 11 fields, got ${f.length}`);
    }
    out.push({ uan: f[0]!, line, fingerprintFields: [f[2]!, f[3]!, f[4]!, f[5]!, f[6]!, f[7]!, f[8]!, f[9]!] });
  }
  return out;
}

export function buildReEcrExport(run: ExportRun, opts: ReEcrPlanOptions): ReEcrBuildResult {
  // Fail-closed base validation first — a corrupt base ECR must never be planned around.
  const base = buildEcrExport(run);
  const parsed = parseEcrContentToFingerprints(base.content);
  const currentRows = parsed.map((p) => ({ uan: p.uan, fingerprintFields: p.fingerprintFields }));

  const plan = planReEcrUpload({
    returnType: opts.returnType,
    currentRows,
    priorApprovedRecords: opts.priorApprovedRecords,
    approvedRegularExists: opts.approvedRegularExists,
    otherReturnInProcess: opts.otherReturnInProcess,
    paymentProcessInitialized: opts.paymentProcessInitialized,
    ...(opts.requestedTargetUans ? { requestedTargetUansForRevision: opts.requestedTargetUans } : {}),
  });

  if (plan.blockers.length > 0) {
    throw new StatutoryExportValidationError('RE_ECR_PLAN_BLOCKED', 'Re-ECR upload planning blocked by portal-state preconditions', plan.blockers.map((code) => ({ employeeCode: '', code, message: code })), undefined, plan);
  }

  const selected = new Set(plan.selectedUans);
  const lines = parsed.filter((p) => selected.has(p.uan)).map((p) => p.line);
  const periodLabel = run.period.periodStart.slice(0, 7);
  const label = opts.returnType.toLowerCase();
  return {
    plan,
    file: {
      filename: `re-ecr_${label}_${periodLabel}.txt`,
      contentType: 'text/plain; charset=utf-8',
      content: lines.length === 0 ? '' : `${lines.join('\n')}\n`,
    },
  };
}
