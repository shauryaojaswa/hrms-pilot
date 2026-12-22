/**
 * THE ONBOARDING CHECKLISTS, AS THEY READ (master prompt B1, B5).
 *
 * The view models are plain functions, so every rule below is pinned here
 * without a browser:
 *
 *   1. the employee's row says the REAL state of the document - missing, on
 *      file, verified, or NOT verified - and never a state the API did not
 *      return;
 *   2. a document on file is NOT a verified identity, and the screen says
 *      why: verification needs a licensed provider;
 *   3. the administrator's rows say what the API said: the salary, the bank
 *      account waiting for a second approver, the statutory identifiers, the
 *      offer letter;
 *   4. an override is never silent, and it never looks like a verification;
 *   5. no raw enum and no raw id in a human surface.
 */
import { describe, expect, it } from 'vitest';
import {
  onboardingIdentityLine,
  onboardingItems,
  onboardingOverrideLine,
  onboardingProcessingLine,
  onboardingProgress,
  verificationExplainer,
  type OnboardingChecklist,
} from '../src/app/self/onboarding/_components/onboarding';
import {
  bankRow,
  checklistProgress,
  documentRows,
  documentTypeLabel,
  letterRow,
  maskIdentifierTail,
  salaryRow,
  statutoryRows,
} from '../src/app/employees/[id]/onboarding/_components/checklist';

const checklist = (over: Partial<OnboardingChecklist> = {}): OnboardingChecklist => ({
  items: [],
  requirements: [
    { documentType: 'MARKSHEET_10', label: 'Class 10 marksheet', required: true },
    { documentType: 'PAN', label: 'PAN', required: true },
    { documentType: 'BANK_PROOF', label: 'Bank proof', required: false },
  ],
  gates: {
    presence: { requiredCount: 2, presentCount: 0, missing: ['MARKSHEET_10', 'PAN'], complete: false },
    verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
    processing: {
      allowed: false,
      basis: 'DOCUMENTS_MISSING',
      identityVerified: false,
      reason: 'Missing required document(s): MARKSHEET_10, PAN.',
    },
  },
  override: null,
  ...over,
});

describe("the employee's own checklist", () => {
  it('says MISSING when the employer asked for it and it is not on file', () => {
    const items = onboardingItems(checklist());
    const marksheet = items.find((item) => item.documentType === 'MARKSHEET_10');
    expect(marksheet?.presence).toBe('MISSING');
    expect(marksheet?.presenceLabel).toBe('Not uploaded');
    // There is nothing to verify about a file that was never uploaded.
    expect(marksheet?.verificationLabel).toBeNull();
    expect(marksheet?.verified).toBe(false);
  });

  it('says ON FILE and NOT VERIFIED for a document that was uploaded', () => {
    const view = checklist({
      items: [
        {
          id: 'd1',
          documentType: 'MARKSHEET_10',
          status: 'UPLOADED',
          verificationStatus: 'NOT_VERIFIED',
          providerId: null,
          verifiedAt: null,
          uploadedAt: '2026-12-21',
          identifierMasked: null,
          fileName: 'scan.pdf',
        },
      ],
    });
    const marksheet = onboardingItems(view).find((item) => item.documentType === 'MARKSHEET_10');
    expect(marksheet?.presence).toBe('ON_FILE');
    expect(marksheet?.presenceLabel).toBe('On file');
    expect(marksheet?.verified).toBe(false);
    expect(marksheet?.verificationLabel).toMatch(/no verification service is configured/i);
    // Never a claim that it is verified.
    expect(marksheet?.verificationLabel).not.toMatch(/^verified/i);
  });

  it('says VERIFIED only when a named provider confirmed it, at a moment', () => {
    const view = checklist({
      items: [
        {
          id: 'd1',
          documentType: 'PAN',
          status: 'UPLOADED',
          verificationStatus: 'VERIFIED',
          providerId: 'some-provider',
          verifiedAt: '2026-12-21T10:00:00.000Z',
          uploadedAt: '2026-12-20',
          identifierMasked: 'XXXXX1234F',
          fileName: 'pan.pdf',
        },
      ],
    });
    const pan = onboardingItems(view).find((item) => item.documentType === 'PAN');
    expect(pan?.verified).toBe(true);
    expect(pan?.verificationLabel).toMatch(/verified by some-provider/i);
  });

  it('does NOT call a document verified when the status says so and nothing else does', () => {
    const view = checklist({
      items: [
        {
          id: 'd1',
          documentType: 'PAN',
          status: 'UPLOADED',
          // A row that CLAIMS a verification nobody performed.
          verificationStatus: 'VERIFIED',
          providerId: null,
          verifiedAt: null,
          uploadedAt: '2026-12-20',
          identifierMasked: null,
          fileName: 'pan.pdf',
        },
      ],
    });
    const pan = onboardingItems(view).find((item) => item.documentType === 'PAN');
    expect(pan?.verified).toBe(false);
    expect(pan?.verificationLabel).toMatch(/not accepted/i);
  });

  it('counts the progress and never paints an empty checklist as a success', () => {
    const progress = onboardingProgress(checklist());
    expect(progress.total).toBe(2);
    expect(progress.done).toBe(0);
    expect(progress.label).toBe('0 of 2 documents on file.');
    expect(progress.complete).toBe(false);

    const none = onboardingProgress(checklist({ requirements: [] }));
    expect(none.total).toBe(0);
    expect(none.complete).toBe(false);
    expect(none.label).toMatch(/has not asked for any documents/i);
  });

  it('says WHY nothing is verified: verification needs a licensed provider', () => {
    const explainer = verificationExplainer(checklist().gates);
    expect(explainer).toMatch(/verification needs a licensed provider/i);
    expect(explainer).toMatch(/NOT verified/i);
    expect(onboardingIdentityLine(checklist().gates)).toMatch(/NOT verified/i);
  });

  it('keeps the three gates apart', () => {
    const view = checklist();
    const processing = onboardingProcessingLine(view.gates);
    expect(processing).toMatch(/not allowed/i);
    expect(processing).not.toMatch(/identity verification/i);
  });

  it('tells the employee about an override, and never as a verification', () => {
    const view = checklist({
      gates: {
        presence: { requiredCount: 2, presentCount: 0, missing: ['MARKSHEET_10', 'PAN'], complete: false },
        verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
        processing: {
          allowed: true,
          basis: 'OVERRIDE',
          identityVerified: false,
          reason: 'Processing allowed by override - identity NOT verified.',
        },
      },
      override: {
        id: 'override-1',
        actorId: 'admin-1',
        reason: 'the marksheet is with the notary',
        grantedAt: '2026-12-21',
        expiresAt: null,
      },
    });
    expect(onboardingProcessingLine(view.gates)).toMatch(/allowed by override - identity NOT verified/i);
    const line = onboardingOverrideLine(view);
    expect(line).toMatch(/notary/i);
    expect(line).toMatch(/NOT verified/i);
    // And there is no override line when there is no override.
    expect(onboardingOverrideLine(checklist())).toBeNull();
  });
});

describe("the administrator's checklist", () => {
  it('says the salary is missing, and why it matters', () => {
    const row = salaryRow([], '/employees/e1/salary');
    expect(row.state).toBe('MISSING');
    expect(row.stateLabel).toBe('No salary assigned');
    expect(row.reason).toMatch(/refuses to run/i);
    expect(row.href).toBe('/employees/e1/salary');
  });

  it('says the salary is assigned, and when it is effective', () => {
    const row = salaryRow(
      [{ id: 's1', ctcPaise: '240000000', validFrom: '2026-04-01', validTo: null }],
      '/employees/e1/salary',
    );
    expect(row.state).toBe('ASSIGNED');
    expect(row.reason).toMatch(/1 Apr 2026/);
    // 240000000 paise is 24,00,000 rupees, in Indian grouping.
    expect(row.reason).toMatch(/24,00,000/);
  });

  it('says the bank account is WAITING for a second approver', () => {
    const row = bankRow(
      [
        {
          id: 'b1',
          accountNumberMasked: '••••1234',
          ifsc: 'HDFC0001234',
          isPrimary: true,
          status: 'PENDING_APPROVAL',
        },
      ],
      '/employees/e1',
    );
    expect(row.state).toBe('PENDING_APPROVAL');
    expect(row.stateLabel).toBe('Waiting for approval');
    expect(row.reason).toMatch(/second person/i);
    expect(row.owner).toBe('A second approver');
  });

  it('says the bank account is missing', () => {
    const row = bankRow([], '/employees/e1');
    expect(row.state).toBe('MISSING');
    expect(row.reason).toMatch(/cannot pay/i);
  });

  it('lists the statutory identifiers, and never prints them', () => {
    const rows = statutoryRows(
      { pan: 'ABCDE1234F', uan: undefined, esicIpNumber: '1234567890', aadhaarRef: undefined },
      '/employees/e1',
    );
    expect(rows.map((row) => row.item)).toEqual([
      'PAN',
      'UAN (PF)',
      'ESIC IP number',
      'Aadhaar reference',
    ]);
    expect(rows[0]!.state).toBe('RECORDED');
    expect(rows[1]!.state).toBe('MISSING');
    // The clear value is never in the reason.
    expect(rows[0]!.reason).not.toContain('ABCDE1234F');
    expect(rows[0]!.reason).toMatch(/•+/);
  });

  it('says the offer letter is generated but NOT accepted', () => {
    const row = letterRow([
      {
        id: 'l1',
        kind: 'OFFER',
        status: 'GENERATED',
        letterNumber: 'OFF-1',
        generatedAt: '2026-12-21',
        acceptedAt: null,
      },
    ]);
    expect(row.state).toBe('WAITING');
    expect(row.stateLabel).toBe('Waiting for the employee');
    expect(row.reason).toMatch(/accept/i);
  });

  it('says the offer letter is accepted, and that an acceptance is not a signature', () => {
    const row = letterRow([
      {
        id: 'l1',
        kind: 'OFFER',
        status: 'ACKNOWLEDGED',
        letterNumber: 'OFF-1',
        generatedAt: '2026-12-20',
        acceptedAt: '2026-12-21',
      },
    ]);
    expect(row.state).toBe('ACCEPTED');
    expect(row.reason).toMatch(/not a digital signature/i);
  });

  it('says the offer letter has not been generated', () => {
    const row = letterRow([]);
    expect(row.state).toBe('MISSING');
    expect(row.stateLabel).toBe('Not generated');
  });

  it('counts the progress without inventing a number', () => {
    const rows = [
      documentRows(
        [{ documentType: 'PAN', label: 'PAN', required: true }],
        new Map([['PAN', { verificationLabel: 'Unverified - no verification service is configured' }]]),
        '/employees/e1/documents',
      )[0]!,
      salaryRow([], '/employees/e1/salary'),
    ];
    const progress = checklistProgress(rows);
    expect(progress.total).toBe(2);
    expect(progress.done).toBe(1);
  });

  it('never prints a raw enum', () => {
    expect(documentTypeLabel('MARKSHEET_10')).toBe('Class 10 marksheet');
    expect(documentTypeLabel('PASSPORT_PHOTO')).toBe('Passport-size photograph');
    expect(documentTypeLabel('AADHAAR')).toBe('Aadhaar');
  });

  it('masks an identifier to its last four characters', () => {
    expect(maskIdentifierTail('ABCDE1234F')).toBe('••••••234F');
    expect(maskIdentifierTail('12')).toBe('••');
    expect(maskIdentifierTail('')).toBe('—');
  });
});
