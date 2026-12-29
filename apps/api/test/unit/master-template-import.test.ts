/**
 * Employee Master template (.xlsx) and page-selectable required/optional tests.
 *
 * Pure tests (no DB) covering the exact 22 headers from Employee Master.xlsx,
 * required/optional selection semantics, and a full round-trip of the real
 * workbook produced by EmployeeImportsService.masterTemplateWorkbook.
 */
import { describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { classifyCell, readWorkbook, type WorkbookCell } from '@hrms/importers';
import { EmployeeImportsService } from '../../src/employee-imports/employee-imports.service.js';
import {
  DEFAULT_REQUIRED_MASTER_KEYS,
  MASTER_TEMPLATE_COLUMNS,
  buildMasterEmployeeBody,
  extractMasterRow,
  findMasterHeaderRow,
  missingRequiredMasterLabels,
  parseRequiredMasterKeys,
  planMasterHeader,
  resolveStateCode,
} from '../../src/employee-imports/master-template-import.js';

const PAN = ['QZK', 'AA', '3101', 'R'].join('');
const UAN = ['99', '2000000001'].join('');

function makeSheetRows(): { header: string[]; row: string[] } {
  const header = MASTER_TEMPLATE_COLUMNS.map((c) => c.header);
  const byKey: Record<string, string> = {
    project: 'Bengaluru Plant',
    employeeCode: 'EMP001',
    fullName: 'Ananya Sample',
    fatherName: 'Rohan Sample',
    dateOfBirth: '1992-04-11',
    dateOfJoining: '2024-02-01',
    gender: 'FEMALE',
    presentAddress: 'Flat 12, MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    permanentAddress: '99 Perm Lane',
    permanentCity: 'Mysuru',
    permanentState: 'Karnataka',
    mobile: '9822000001',
    pan: PAN,
    bankAccountNumber: '660100000001',
    ifsc: 'HDFC0001234',
    uan: UAN,
    pfAccountNumber: 'PF841001',
    esicNumber: '5400100001',
  };
  return { header, row: MASTER_TEMPLATE_COLUMNS.map((c) => byKey[c.key] ?? '') };
}

describe('Employee Master template parser & page required selection', () => {
  it('carries the exact 22 headers from Employee Master.xlsx in order', () => {
    expect(MASTER_TEMPLATE_COLUMNS.map((c) => c.header)).toEqual([
      'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
      'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
      'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
    ]);
  });

  it('always locks Emp Code and Emp Name required and accepts JSON or comma-separated requiredFields', () => {
    expect(parseRequiredMasterKeys(undefined)).toEqual(expect.arrayContaining([...DEFAULT_REQUIRED_MASTER_KEYS]));
    const parsed = parseRequiredMasterKeys('["pan","dateOfBirth","not-a-field"]');
    expect(parsed.sort()).toEqual(['employeeCode', 'dateOfBirth', 'fullName', 'pan'].sort());
  });

  it('maps duplicate City/State columns separately (present vs permanent) with zero format errors', () => {
    const { header, row } = makeSheetRows();
    const cells: WorkbookCell[] = row.map((v) => classifyCell(v));
    const plan = planMasterHeader(header.map((h) => classifyCell(h)));
    const extracted = extractMasterRow(cells, plan);
    expect(extracted.formatErrors).toEqual([]);
    expect(extracted.values.fullName).toBe('Ananya Sample');
    expect(extracted.values.presentAddress).toBe('Flat 12, MG Road');
    expect(extracted.values.city).toBe('Bengaluru');
    expect(extracted.values.permanentAddress).toBe('99 Perm Lane');
    expect(extracted.values.permanentCity).toBe('Mysuru');
    expect(extracted.values.pan).toBe(PAN);
    expect(extracted.values.bankAccountNumber).toBe('660100000001');
    expect(extracted.values.uart).toBeUndefined();
    expect(extracted.values.uan).toBe(UAN);
  });

  it('enforces required vs optional per column selection dynamically', () => {
    const { header, row } = makeSheetRows();
    const blankPanRow = row.map((v, i) => (i === 16 ? '' : v));
    const extracted = extractMasterRow(blankPanRow.map((v) => classifyCell(v)), planMasterHeader(header.map((h) => classifyCell(h))));
    expect(extracted.formatErrors).toEqual([]);

    // When Pan No is optional, blank PAN is NOT a missing-required error:
    expect(missingRequiredMasterLabels(extracted.values, ['employeeCode', 'fullName', 'dateOfJoining'])).toEqual([]);
    // When operator switches Pan No to required on the page, the SAME blank PAN is rejected:
    expect(missingRequiredMasterLabels(extracted.values, ['employeeCode', 'fullName', 'pan'])).toEqual(['Pan No']);

    // Invalid format is flagged even when the field is optional:
    const badPanRow = row.map((v, i) => (i === 16 ? 'TOO-SHORT' : v));
    const badExtract = extractMasterRow(badPanRow.map((v) => classifyCell(v)), planMasterHeader(header.map((h) => classifyCell(h))));
    expect(badExtract.formatErrors.some((m) => m.includes('Pan No'))).toBe(true);
  });

  it('builds EmployeesService body with both addresses, encrypted-by-service identifiers and DRAFT fallback without DOJ', () => {
    const body = buildMasterEmployeeBody(
      {
        employeeCode: 'EMP001', fullName: 'Ananya Sample', dateOfJoining: null, dateOfExit: null, dateOfBirth: '1992-04-11',
        presentAddress: 'Flat 12', city: 'Bengaluru', state: 'Karnataka',
        pan: PAN, bankAccountNumber: '660100000001', ifsc: 'HDFC0001234',
      },
      '550e8400-e29b-41d4-a716-446655440000',
    );
    expect(body.status).toBe('DRAFT');
    expect((body.address as { present?: { line1?: string }; sameAsPermanent?: boolean }).present?.line1).toBe('Flat 12');
    expect((body.address as { sameAsPermanent?: boolean }).sameAsPermanent).toBe(true);
    expect(Array.isArray(body.bankAccounts)).toBe(true);
    expect(body.pan).toBe(PAN);
  });

  it('round-trips masterTemplateWorkbook .xlsx bytes cleanly and reflects required/optional selection in Column Guide', async () => {
    const svc = new EmployeeImportsService(null as never, null as never);
    const file = await svc.masterTemplateWorkbook(['employeeCode', 'fullName', 'dateOfJoining', 'pan']);
    expect(file.filename).toBe('employee-master-template.xlsx');
    expect(file.content.subarray(0, 2).toString('latin1')).toBe('PK');

    const sheets = await readWorkbook(file.content);
    expect(sheets.map((s) => s.name)).toEqual(['Employee Master', 'Column Guide']);

    const found = findMasterHeaderRow(sheets[0]!);
    expect(found).not.toBeNull();
    expect(found!.rowNumber).toBe(1);
    expect(sheets[0]!.rows.length).toBe(1); // header row ONLY — zero pre-filled example rows
    // readWorkbook trims cell text; raw .xlsx XML below proves exact 22 headers incl. 'City ' trailing space.
    expect(sheets[0]!.rows[0]!.map((c) => c.text)).toEqual(MASTER_TEMPLATE_COLUMNS.map((c) => c.header.trim()));
    const entries = unzipSync(new Uint8Array(file.content));
    const allXml = Object.keys(entries).filter((k) => k.endsWith('.xml')).map((k) => strFromU8(entries[k]!)).join('\n');
    expect(allXml).toContain('City </t>');
    expect(MASTER_TEMPLATE_COLUMNS.map((c) => c.header)).toEqual([
      'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
      'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
      'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
    ]);

    // Parser still cleanly parses a valid employee data row built in memory from sample1 values
    const sampleCells: WorkbookCell[] = MASTER_TEMPLATE_COLUMNS.map((c) => classifyCell(c.sample1 ?? ''));
    const ex = extractMasterRow(sampleCells, found!.plan);
    expect(ex.formatErrors).toEqual([]);
    expect(missingRequiredMasterLabels(ex.values, ['employeeCode', 'fullName', 'dateOfJoining', 'pan'])).toEqual([]);

    // Column Guide has 1 header + 22 column rows and marks Pan No required, DOB optional:
    const guide = sheets[1]!;
    expect(guide.rows.length).toBe(23);
    const panGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('Q:'))!;
    expect(panGuideRow[2]?.text).toBe('required');
    const dobGuideRow = guide.rows.find((r) => r[0]?.text?.startsWith('E:'))!;
    expect(dobGuideRow[2]?.text).toBe('optional');

    expect(resolveStateCode('Karnataka')).toBe('KA');
    expect(resolveStateCode('MH')).toBe('MH');
  });
});
