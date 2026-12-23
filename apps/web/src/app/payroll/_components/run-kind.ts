/**
 * Payroll run kinds.
 *
 * The database constraint (migration 0041) lists the kinds the API accepts.
 * These are the labels a payroll manager reads; the same settlement rule the
 * engine and the assembler use (`/settle|final|fnf/i`) decides whether a run
 * carries terminal dues, so the screen and the engine can never disagree
 * about which kind is a settlement.
 */

export const RUN_KIND_OPTIONS: { value: string; label: string }[] = [
  { value: 'REGULAR', label: 'Regular monthly run' },
  { value: 'OFF_CYCLE', label: 'Off-cycle run' },
  { value: 'ARREARS', label: 'Arrears' },
  { value: 'SUPPLEMENTARY', label: 'Supplementary run' },
  { value: 'BONUS', label: 'Bonus run' },
  { value: 'SETTLEMENT', label: 'Settlement' },
  { value: 'FINAL_SETTLEMENT', label: 'Final settlement' },
  { value: 'FULL_AND_FINAL', label: 'Full and final (F&F)' },
  { value: 'FNF', label: 'Full and final (FNF)' },
];

export function isSettlementRunKind(runKind?: string | null): boolean {
  return /settle|final|fnf/i.test(runKind ?? '');
}

/** The label for a run kind; empty when it is the ordinary monthly run. */
export function runKindLabel(runKind?: string | null): string {
  if (!runKind || runKind === 'REGULAR') return '';
  return RUN_KIND_OPTIONS.find((o) => o.value === runKind)?.label ?? runKind;
}
