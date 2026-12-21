/**
 * THE UI LOCK (design §4.4, lock 3).
 *
 * The badge is pinned here, without a browser: the view model is a plain
 * function, so the rule can be tested directly.
 *
 * THE RULE
 *
 *   1. For every state the NOOP verifier can produce, the badge text does
 *      not read like a verification - except the NOT VERIFIED state itself,
 *      whose label is "Unverified - no verification service is configured".
 *   2. The only branch that renders a positive mark requires a provider id
 *      AND a timestamp. A row whose status says VERIFIED without them is
 *      NOT styled as verified and does not say "Verified by".
 *   3. The three gates are three different words: the checklist header says
 *      what is on file AND what the identity state is, and the processing
 *      line says the decision and says that it is not an identity
 *      verification.
 */
import { describe, expect, it } from 'vitest';
import {
  REACHABLE_WITHOUT_A_PROVIDER,
  checklistHeadline,
  formatCheckLine,
  overrideLine,
  processingLine,
  verificationBadgeView,
} from '../src/app/documents/_components/verification-badge';

describe('the verification badge', () => {
  it('never says "verified" for a state the noop verifier can produce', () => {
    for (const status of REACHABLE_WITHOUT_A_PROVIDER) {
      const view = verificationBadgeView({ verificationStatus: status });
      if (status === 'NOT_VERIFIED') {
        // The one state whose label may contain the word: it says UNVERIFIED.
        expect(view.label).toMatch(/unverified/i);
        expect(view.label).toBe('Unverified - no verification service is configured');
      } else {
        expect(view.label).not.toMatch(/verified/i);
      }
      expect(view.positive).toBe(false);
    }
  });

  it('does not render a positive mark without a provider AND a timestamp', () => {
    // The status alone is not enough.
    const noProvider = verificationBadgeView({ verificationStatus: 'VERIFIED' });
    expect(noProvider.positive).toBe(false);
    expect(noProvider.label).not.toMatch(/verified by/i);
    expect(noProvider.tone).toBe('danger');

    const noTimestamp = verificationBadgeView({
      verificationStatus: 'VERIFIED',
      providerId: 'some-provider',
    });
    expect(noTimestamp.positive).toBe(false);
    expect(noTimestamp.label).not.toMatch(/verified by/i);

    // The noop's provider id is not a provider.
    const noop = verificationBadgeView({
      verificationStatus: 'VERIFIED',
      providerId: 'none',
      verifiedAt: '2026-12-21',
    });
    expect(noop.positive).toBe(false);
    expect(noop.label).not.toMatch(/verified by/i);

    // A named provider and a timestamp: now, and only now, it is positive.
    const real = verificationBadgeView({
      verificationStatus: 'VERIFIED',
      providerId: 'some-provider',
      verifiedAt: '2026-12-21',
    });
    expect(real.positive).toBe(true);
    expect(real.label).toMatch(/verified by some-provider/i);
  });

  it('says what the format check is, and what it is not', () => {
    expect(formatCheckLine('WELL_FORMED')).toBe('Format looks valid - this is not a verification');
    expect(formatCheckLine('MALFORMED')).toMatch(/not a verification/i);
    expect(formatCheckLine('NOT_CHECKED')).toMatch(/not a verification/i);
    for (const state of ['WELL_FORMED', 'MALFORMED', 'NOT_CHECKED']) {
      expect(formatCheckLine(state)).not.toMatch(/verified by/i);
    }
  });

  it('shows the upload in its own words', () => {
    const view = verificationBadgeView({ verificationStatus: 'NOT_VERIFIED', uploadedAt: '2026-12-21' });
    expect(view.uploadedLine).toMatch(/uploaded/i);
    expect(view.uploadedLine).toMatch(/not verified/i);
  });
});

describe('the three gates', () => {
  const gates = {
    presence: { requiredCount: 6, presentCount: 4, missing: ['PAN', 'BANK_PROOF'], complete: false },
    verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
    processing: { allowed: false, basis: 'DOCUMENTS_MISSING', identityVerified: false, reason: 'Missing required document(s): PAN, BANK_PROOF.' },
  };

  it('says what is on file and what the identity is, in two sentences', () => {
    const headline = checklistHeadline(gates);
    expect(headline).toMatch(/documents on file: 4 of 6/i);
    expect(headline).toMatch(/identity verification: not available/i);
    // Never a single word that could be read as both.
    expect(headline).not.toMatch(/\bcomplete\b/i);
  });

  it('says the processing decision in its own words', () => {
    const line = processingLine(gates);
    expect(line).toMatch(/not allowed/i);
    expect(line).not.toMatch(/identity verification: not available/i);
  });

  it('does not let "allowed on documents on file" read as a verification', () => {
    const allowed = processingLine({
      ...gates,
      presence: { requiredCount: 2, presentCount: 2, missing: [], complete: true },
      processing: { allowed: true, basis: 'DOCUMENTS_PRESENT', identityVerified: false, reason: 'All required documents are on file.' },
    });
    expect(allowed).toMatch(/allowed on documents on file/i);
    expect(allowed).toMatch(/not an identity verification/i);
    expect(allowed).not.toMatch(/verified by/i);
  });
});

describe('the audited override', () => {
  const overrideGates = {
    presence: { requiredCount: 2, presentCount: 1, missing: ['PAN'], complete: false },
    verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
    processing: {
      allowed: true,
      basis: 'OVERRIDE',
      identityVerified: false,
      reason: 'Processing allowed by override - identity NOT verified.',
      override: {
        id: 'override-1',
        actorId: 'admin-1',
        reason: 'The Aadhaar scan is with the notary',
        grantedAt: '2026-12-21',
        expiresAt: null,
      },
    },
  };

  it('says that processing was allowed BY AN OVERRIDE, and that the identity is NOT verified', () => {
    const line = processingLine(overrideGates);
    expect(line).toMatch(/allowed by override - identity NOT verified/i);
    // And never a verified-looking badge.
    expect(line).not.toMatch(/verified by/i);
    expect(line).not.toMatch(/identity verified/i);
  });

  it('names the override, the administrator and the reason', () => {
    const line = overrideLine(overrideGates);
    expect(line).toMatch(/override-1/);
    expect(line).toMatch(/admin-1/);
    expect(line).toMatch(/with the notary/i);
    expect(line).toMatch(/2026/i);
  });

  it('has no override line when there is no override', () => {
    expect(
      overrideLine({
        presence: { requiredCount: 2, presentCount: 2, missing: [], complete: true },
        verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
        processing: { allowed: true, basis: 'DOCUMENTS_PRESENT', identityVerified: false },
      }),
    ).toBeNull();
    expect(overrideLine(null)).toBeNull();
  });
});
