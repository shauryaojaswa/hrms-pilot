import { describe, expect, it } from 'vitest';
import { approveGate, lockGate, monthLabel, periodLabel } from '../src/app/payroll/_components/period';

/**
 * The gates decide whether a payroll manager is offered "Approve" and "Lock".
 * They must MIRROR the API's own rules, or the screen offers a button the API
 * will refuse:
 *   approve: the run must be COMPUTED or PENDING_APPROVAL
 *   lock:    the run must be APPROVED, with no blockers
 */
describe('the approve gate', () => {
  it('allows a computed run and a run waiting for approval', () => {
    expect(approveGate({ status: 'COMPUTED' }).allowed).toBe(true);
    expect(approveGate({ status: 'PENDING_APPROVAL' }).allowed).toBe(true);
  });

  it('refuses a failed run, and says why', () => {
    const gate = approveGate({ status: 'FAILED' });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/failed/i);
  });

  it('refuses a run that is still computing', () => {
    const gate = approveGate({ status: 'COMPUTING' });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/computed/i);
  });

  it('refuses a run that is already approved or locked', () => {
    expect(approveGate({ status: 'APPROVED' }).allowed).toBe(false);
    expect(approveGate({ status: 'LOCKED' }).allowed).toBe(false);
  });

  it('never offers approve with no reason attached', () => {
    for (const status of ['COMPUTED', 'PENDING_APPROVAL', 'FAILED', 'COMPUTING', 'APPROVED', 'LOCKED']) {
      const gate = approveGate({ status });
      if (gate.allowed) expect(gate.reason).toBe('');
      else expect(gate.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('the lock gate', () => {
  it('allows an approved run with no blockers', () => {
    expect(lockGate({ status: 'APPROVED', blockers: [] }).allowed).toBe(true);
  });

  it('refuses to lock an unapproved run and says to approve it first', () => {
    const gate = lockGate({ status: 'COMPUTED', blockers: [] });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/approve/i);
  });

  it('refuses to lock a run with blockers and says how many', () => {
    const gate = lockGate({ status: 'APPROVED', blockers: [{ code: 'X' }, { code: 'Y' }] });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/2 blockers/);
  });

  it('refuses to lock a failed run', () => {
    expect(lockGate({ status: 'FAILED', blockers: [] }).allowed).toBe(false);
  });
});

describe('the period label', () => {
  it('says the month in words', () => {
    expect(monthLabel(2026, 11)).toBe('November 2026');
    expect(monthLabel(2026, 1)).toBe('January 2026');
  });

  it('says nothing when the run has no period, rather than a wrong month', () => {
    expect(periodLabel({})).toBe('');
    expect(periodLabel({ periodYear: 2026 })).toBe('');
    expect(periodLabel({ periodMonth: 11 })).toBe('');
    expect(periodLabel({ periodYear: 2026, periodMonth: 11 })).toBe('November 2026');
  });
});
