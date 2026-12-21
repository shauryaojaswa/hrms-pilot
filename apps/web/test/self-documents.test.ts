/**
 * THE EMPLOYEE'S VIEW OF THEIR DOCUMENTS, AND THE ADMINISTRATOR'S VIEW OF
 * THE ACCOUNT (design §3.1, §2.3).
 *
 * The rules below are pinned here, without a browser: the view models are
 * plain functions.
 *
 * THE RULES
 *
 *   1. the employee's screen says the SAME three things the administrator's
 *      screen says, in the SAME words - and never in one word;
 *   2. a document on file is NOT an identity verification, and the screen
 *      says so before anybody has to ask;
 *   3. an override says what it is: processing allowed by override, identity
 *      NOT verified;
 *   4. what is still missing is a LIST of documents a person can act on;
 *   5. the invite state says which employee the code binds, and never says
 *      "any employee".
 */
import { describe, expect, it } from 'vitest';
import {
  missingDocuments,
  requirementRows,
  selfHeadline,
  selfIdentityLine,
  selfMissingStatement,
  selfOverrideLine,
  selfProcessingLine,
  uploadHint,
  type SelfChecklist,
} from '../src/app/self/_components/self-documents';
import {
  accountStateLine,
  inviteStateLine,
  type EmployeeAccountView,
} from '../src/app/employees/_components/invite-state';

const checklist = (over: Partial<SelfChecklist> = {}): SelfChecklist => ({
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
  ...over,
});

describe("the employee's own view", () => {
  it('never collapses the three gates into one word', () => {
    const view = checklist();
    const headline = selfHeadline(view);
    expect(headline).toMatch(/documents on file: 0 of 2/i);
    expect(headline).toMatch(/identity verification: not available/i);
    // Never a single word that could be read as both.
    expect(headline).not.toMatch(/\bcomplete\b/i);

    // The identity line says the truth: nothing is verified.
    expect(selfIdentityLine(view)).toMatch(/not available - no verification service is configured/i);
    expect(selfIdentityLine(view)).not.toMatch(/verified by/i);

    // And the processing line is about processing.
    expect(selfProcessingLine(view)).toMatch(/not allowed/i);
    expect(selfProcessingLine(view)).not.toMatch(/identity verification: not available/i);
  });

  it('says what is still missing, as a list a person can act on', () => {
    const view = checklist();
    expect(missingDocuments(view).map((row) => row.documentType)).toEqual(['MARKSHEET_10', 'PAN']);
    const statement = selfMissingStatement(view);
    expect(statement).toMatch(/not allowed/i);
    expect(statement).toMatch(/Class 10 marksheet/);
    expect(statement).toMatch(/PAN/);
    // An optional document that is missing is not "missing".
    expect(statement).not.toMatch(/Bank proof/);
  });

  it('counts a document on file as present, and never as verified', () => {
    const view = checklist({
      items: [
        {
          id: 'd1',
          documentType: 'MARKSHEET_10',
          status: 'UPLOADED',
          verificationStatus: 'NOT_VERIFIED',
          formatCheck: 'WELL_FORMED',
          providerId: null,
          verifiedAt: null,
          identifierMasked: null,
          uploadedAt: '2026-12-21',
          fileName: 'scan.pdf',
        },
      ],
    });
    const rows = requirementRows(view);
    expect(rows.find((row) => row.documentType === 'MARKSHEET_10')?.present).toBe(true);
    expect(rows.find((row) => row.documentType === 'PAN')?.present).toBe(false);
    expect(missingDocuments(view).map((row) => row.documentType)).toEqual(['PAN']);
  });

  it('tells the employee that an override concerns them, and is not a verification', () => {
    const view = checklist({
      gates: {
        presence: { requiredCount: 2, presentCount: 0, missing: ['MARKSHEET_10', 'PAN'], complete: false },
        verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
        processing: {
          allowed: true,
          basis: 'OVERRIDE',
          identityVerified: false,
          reason: 'Processing allowed by override - identity NOT verified.',
          override: {
            id: 'override-1',
            actorId: 'admin-1',
            reason: 'the marksheet is with the notary',
            grantedAt: '2026-12-21',
            expiresAt: null,
          },
        },
      },
    });
    expect(selfProcessingLine(view)).toMatch(/allowed by override - identity NOT verified/i);
    expect(selfProcessingLine(view)).not.toMatch(/verified by/i);
    const override = selfOverrideLine(view);
    expect(override).toMatch(/override-1/);
    expect(override).toMatch(/admin-1/);
    expect(override).toMatch(/notary/i);
    // And the plain statement says it too.
    expect(selfMissingStatement(view)).toMatch(/override/i);
    expect(selfMissingStatement(view)).toMatch(/NOT verified/i);
  });

  it('has no override line when there is no override', () => {
    expect(selfOverrideLine(checklist())).toBeNull();
  });

  it('warns about the consent before an identity document is picked', () => {
    expect(uploadHint('MARKSHEET_10')).toMatch(/PDF, a PNG or a JPEG/i);
    expect(uploadHint('PAN')).toMatch(/EMPLOYEE_DOCUMENT_COLLECTION/);
    expect(uploadHint('PAN')).toMatch(/never stored/i);
    expect(uploadHint('PAN')).toMatch(/ask your employer/i);
  });
});

describe("the administrator's view of the account", () => {
  const invite = (over: Partial<EmployeeAccountView['invites'][number]> = {}) => ({
    id: 'invite-1',
    employeeId: 'employee-1',
    status: 'PENDING',
    issuedBy: 'admin-1',
    issuedAt: '2026-12-21',
    expiresAt: '2026-12-28',
    redeemedAt: null,
    redeemedBy: null,
    revokedAt: null,
    ...over,
  });

  it('says the state of each invite, and never that it is expired when it is not', () => {
    const now = new Date('2026-12-21');
    expect(inviteStateLine(invite(), now)).toMatch(/outstanding/i);
    expect(inviteStateLine(invite({ status: 'REDEEMED', redeemedAt: '2026-12-21' }), now)).toMatch(/redeemed/i);
    expect(inviteStateLine(invite({ status: 'REVOKED', revokedAt: '2026-12-21' }), now)).toMatch(/revoked/i);
    expect(
      inviteStateLine(invite({ expiresAt: '2026-12-20' }), now),
    ).toMatch(/expired/i);
  });

  it('says that the code binds THIS employee, and that it is one use', () => {
    const now = new Date('2026-12-21');
    const line = inviteStateLine(invite(), now);
    expect(line).toMatch(/one use/i);
    expect(line).toMatch(/this employee record only/i);
  });

  it('says plainly whether the employee has an account', () => {
    const none: EmployeeAccountView = {
      employeeId: 'employee-1',
      boundUserId: null,
      boundEmail: null,
      boundAt: null,
      invites: [],
      outstanding: 0,
    };
    expect(accountStateLine(none)).toMatch(/no account yet/i);
    expect(accountStateLine(none)).toMatch(/issue an invite code/i);

    const outstanding: EmployeeAccountView = { ...none, outstanding: 2 };
    expect(accountStateLine(outstanding)).toMatch(/2 invite codes/i);

    const bound: EmployeeAccountView = {
      ...none,
      boundUserId: 'user-1',
      boundEmail: 'a@it.test',
      boundAt: '2026-12-21',
    };
    expect(accountStateLine(bound)).toMatch(/linked to an account/i);
    expect(accountStateLine(bound)).toMatch(/this employee record only/i);
  });
});
