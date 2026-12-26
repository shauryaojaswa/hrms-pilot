/**
 * StatutoryExportValidationError must be a client-facing 400 (never an opaque 500),
 * with UAN/Aadhaar 12-digit sequences masked in any diagnostic text.
 * Pure unit tests — no DB, no network.
 */
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { HttpExceptionFilter } from '../src/common/error.filter.js';
import { StatutoryExportValidationError } from '../src/exports/export-builders.js';
import { ExportsService } from '../src/exports/exports.service.js';

function runFilter(err: unknown): { status: number; body: any } {
  const out = { status: 0, body: null as any };
  const res = {
    status(code: number) { out.status = code; return this; },
    json(b: any) { out.body = b; return this; },
  };
  const host: any = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ logMessage: '' }) }),
  };
  new HttpExceptionFilter().catch(err, host);
  return out;
}

describe('StatutoryExportValidationError handling', () => {
  it('HttpExceptionFilter maps it to 400 with machine code and masks 12-digit sequences', () => {
    const uan = '123456789012';
    const err = new StatutoryExportValidationError(
      'ECR_VALIDATION_FAILED',
      'ECR failed cross-field validation — file not generated',
      [{ employeeCode: uan, code: 'ECR_EPS_WAGE_MISMATCH', message: 'Duplicate UAN ' + uan + ' in same ECR file' }],
      [],
    );
    const r = runFilter(err);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('ECR_VALIDATION_FAILED');
    expect(r.body.message).toContain('cross-field');
    expect(JSON.stringify(r.body)).not.toContain(uan);
    expect(r.body.issues[0].code).toBe('ECR_EPS_WAGE_MISMATCH');
  });

  it('recordEcrFiling with runId turns an invalid base ECR into 400 BadRequestException, never 500', async () => {
    const fakeRun: any = {
      period: { periodStart: '2026-11-01', periodEnd: '2026-11-30' },
      employees: [
        {
          employeeCode: 'E1',
          fullName: 'Synthetic Employee One',
          uan: '123456789012',
          grossPaise: '2000000',
          paidDays: 30,
          ncpDays: 0,
          pf: null, // triggers ECR_MISSING_PF_TRACE in buildEcrExport
          lines: [{ code: 'PF_EMPLOYEE', amountPaise: '120000' }],
        },
      ],
    };
    const svc: any = new ExportsService({ withTenant: async () => { throw new Error('DB must not be reached on invalid ECR'); } } as any);
    svc.loadRun = async () => fakeRun;
    let caught: unknown = null;
    try {
      await svc.recordEcrFiling({ tenantId: 't1', userId: 'u1' } as any, {
        wageMonth: '2026-11',
        returnType: 'REGULAR',
        runId: '11111111-1111-1111-1111-111111111111',
        reference: 'TEST-REF-1',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    expect((caught as BadRequestException).getStatus()).toBe(400);
  });
});
