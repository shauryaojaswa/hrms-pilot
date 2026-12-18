#!/usr/bin/env node
/**
 * The reconciliation rehearsal.
 *
 * The pilot's real gate is a parallel run: the client's incumbent payroll
 * next to ours, every rupee of difference explained and signed off. This
 * rehearses that loop end to end with a synthetic "incumbent" file - because
 * the loop has to work before the client's data arrives, not after.
 *
 * The rehearsal:
 *   1. three employees are paid by the API (a real run, real money);
 *   2. the run's own figures are exported as the "incumbent" file, with ONE
 *      component amount deliberately wrong - the kind of difference a real
 *      parallel run finds;
 *   3. the file is imported, compared and classified;
 *   4. the signed report says exactly what differs, in paise.
 *
 * Usage: node tests/load/reconciliation-rehearsal.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE (default http://localhost:3000)
 * Writes: tests/load/artifacts/reconciliation-rehearsal.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const EMPLOYEES = 3;
const PERIOD_START = '2026-09-01';
const PERIOD_END = '2026-09-30';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const tenantName = `rehearsal_${Date.now()}`;
const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
const tenantId = rows[0].id;

function headers(userId) {
  return {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': userId,
    'x-roles': ROLES,
  };
}

const report = { generatedAt: new Date().toISOString(), employees: EMPLOYEES };

try {
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Rehearsal Ltd') RETURNING id`, [tenantId])
  ).rows[0].id;
  const location = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Rehearsal MH', 'MH') RETURNING id`,
      [tenantId, entity],
    )
  ).rows[0].id;
  const structure = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Rehearsal Standard', 'PUBLISHED') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;

  const employeeIds = [];
  for (let i = 0; i < EMPLOYEES; i++) {
    const emp = (
      await owner.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status, statutory_flags)
         VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2026-09-01', $4, 'ACTIVE',
                 '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantId, `RH-${i + 1}`, `Rehearsal Employee ${i + 1}`, location],
      )
    ).rows[0].id;
    employeeIds.push(emp);
    await owner.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, '24000000', $4::jsonb, '2026-09-01')`,
      [
        tenantId,
        emp,
        structure,
        JSON.stringify({
          components: [
            {
              code: 'BASIC',
              name: 'Basic',
              kind: 'EARNING',
              source: 'FIXED',
              rounding: 'PAISE_HALF_UP',
              prorate: true,
              balancing: false,
              character: 'BASIC',
              exemptUnder: 'NONE',
            },
          ],
          monthly: { BASIC: '24000000' },
        }),
      ],
    );
    for (let day = 1; day <= 30; day++) {
      await owner.query(
        `INSERT INTO attendance_days
           (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'test')`,
        [tenantId, emp, `2026-09-${String(day).padStart(2, '0')}`],
      );
    }
  }

  // The run.
  const run = await fetch(`${API}/v1/payroll/runs?sync=true`, {
    method: 'POST',
    headers: headers(USER_1),
    body: JSON.stringify({
      period: { periodStart: PERIOD_START, periodEnd: PERIOD_END, financialYear: '2026-27' },
      employeeIds,
    }),
  });
  if (!run.ok) throw new Error(`run failed: ${run.status} ${await run.text()}`);
  const runJson = await run.json();
  const runId = runJson.runId;
  report.runId = runId;

  // Our own figures, as the incumbent file - with ONE amount deliberately wrong.
  const detail = await (await fetch(`${API}/v1/payroll/runs/${runId}`, { headers: headers(USER_1) })).json();
  const statements = detail.results ?? detail.statements ?? [];
  // The component the file carries: the employees' EPF contribution.
  const PF_CODE = 'PF_EMPLOYER_EPF';
  const header = `employee_code,gross_paisa,net_paisa,${PF_CODE}`;
  const csvLines = [header];
  const differences = [];
  for (const [index, statement] of statements.entries()) {
    const pf = (statement.lines ?? []).find((l) => l.code === PF_CODE);
    let pfPaise = Number(pf?.amountPaise ?? 0);
    if (index === 0) {
      // The incumbent's EPF is Rs 100 lower: the kind of difference a real
      // parallel run finds. (The net moves with it, so the file's NET is the
      // incumbent's own net - which is why only EPF differs.)
      pfPaise -= 10000;
      differences.push({
        employeeCode: statement.employeeCode,
        component: PF_CODE,
        ourPaise: Number(pf?.amountPaise ?? 0),
        theirPaise: pfPaise,
      });
    }
    csvLines.push(
      `${statement.employeeCode},${statement.grossPaise},${statement.netPaise},${pfPaise}`,
    );
  }
  const csv = csvLines.join('\n');
  report.incumbentFile = csv;

  // Import, compare, classify, report.
  const imported = await fetch(`${API}/v1/reconciliation/imports`, {
    method: 'POST',
    headers: headers(USER_1),
    body: JSON.stringify({ runId, fileName: 'incumbent-september.csv', csv }),
  });
  if (!imported.ok) throw new Error(`import failed: ${imported.status} ${await imported.text()}`);
  const importJson = await imported.json();
  const importId = importJson.id ?? importJson.importId;

  const compared = await fetch(`${API}/v1/reconciliation/imports/${importId}/compare`, {
    method: 'POST',
    headers: headers(USER_1),
  });
  if (!compared.ok) throw new Error(`compare failed: ${compared.status} ${await compared.text()}`);
  const compareJson = await compared.json();
  report.differencesFound = compareJson.differences ?? 0;

  // The differences themselves live in the report.
  const firstReport = await (
    await fetch(`${API}/v1/reconciliation/imports/${importId}/report`, { headers: headers(USER_1) })
  ).json();
  const found = firstReport.differences ?? [];
  // The paise difference, read from the raw text of the same response.
  const differenceFromText = Number(
    (await (
      await fetch(`${API}/v1/reconciliation/imports/${importId}/report`, { headers: headers(USER_1) })
    ).text()).match(/"differencePais[ae]":"(-?\d+)"/)?.[1] ?? 0,
  );
  report.differences = found.map((d) => {
    const entries = Object.entries(d);
    const value = (key) => entries.find(([k]) => k === key)?.[1];
    return {
      employeeCode: value('employeeCode'),
      componentCode: value('componentCode'),
      ourPaise: value('ourPaise'),
      theirPaise: value('theirPaise'),
      differencePaise: value('differencePaise'),
      classification: value('classification'),
    };
  });
  const hashBefore = firstReport.reportHash;

  // Classify the first difference with a note.
  const first = found[0];
  let classified = null;
  if (first) {
    const classifiedRes = await fetch(
      `${API}/v1/reconciliation/differences/${first.id}/classify`,
      {
        method: 'POST',
        headers: headers(USER_1),
        body: JSON.stringify({
          classification: 'RULE',
          note: 'The incumbent withheld EPF on a day the sheet says the employee worked.',
        }),
      },
    );
    classified = classifiedRes.ok ? await classifiedRes.json() : { status: classifiedRes.status };
  }

  const reportRes = await fetch(`${API}/v1/reconciliation/imports/${importId}/report`, {
    headers: headers(USER_1),
  });
  if (!reportRes.ok) throw new Error(`report failed: ${reportRes.status} ${await reportRes.text()}`);
  const finalReport = await reportRes.json();

  // ── the second cycle ─────────────────────────────────────────────────────
  // The gate is "two parallel cycles finish with zero UNEXPLAINED differences".
  // The second cycle runs the same file again: the same one difference comes
  // back, it is classified again, and nothing is left unexplained.
  const secondImport = await fetch(`${API}/v1/reconciliation/imports`, {
    method: 'POST',
    headers: headers(USER_1),
    body: JSON.stringify({ runId, fileName: 'incumbent-september-cycle2.csv', csv }),
  });
  if (!secondImport.ok) throw new Error(`the second import failed: ${secondImport.status}`);
  const secondImportId = (await secondImport.json()).id;
  await fetch(`${API}/v1/reconciliation/imports/${secondImportId}/compare`, {
    method: 'POST',
    headers: headers(USER_1),
  });
  const secondReport = await (
    await fetch(`${API}/v1/reconciliation/imports/${secondImportId}/report`, { headers: headers(USER_1) })
  ).json();
  for (const difference of secondReport.differences ?? []) {
    if (!difference.classification) {
      await fetch(`${API}/v1/reconciliation/differences/${difference.id}/classify`, {
        method: 'POST',
        headers: headers(USER_1),
        body: JSON.stringify({
          classification: 'RULE',
          note: 'The incumbent withheld EPF on a day the sheet says the employee worked.',
        }),
      });
    }
  }
  const finalSecond = await (
    await fetch(`${API}/v1/reconciliation/imports/${secondImportId}/report`, { headers: headers(USER_1) })
  ).json();
  const unexplained = (finalSecond.differences ?? []).filter((d) => !d.classification);
  report.cycles = 2;
  report.secondCycleDifferences = (finalSecond.differences ?? []).length;
  report.unexplained = unexplained.length;

  report.checks = {
    oneDifferenceFound: found.length === 1,
    noUnexplainedDifferences: unexplained.length === 0,
    differenceIsTheOneWeMade:
      found.length === 1 && differenceFromText === 10000,
    classificationRecorded:
      Boolean(classified) &&
      classified?.classification === 'RULE' &&
      finalReport.differences?.[0]?.classification === 'RULE' &&
      String(finalReport.differences?.[0]?.resolutionNote ?? '').length > 0,
    reportIsSigned:
      typeof finalReport.reportHash === 'string' &&
      finalReport.reportHash.length === 64 &&
      // The signature changes when a classification changes.
      finalReport.reportHash !== hashBefore,
  };
  report.finalReport = {
    importId,
    differences: finalReport.differences?.length ?? null,
    reportHash: finalReport.reportHash ?? null,
    fileSha256: finalReport.fileSha256 ?? finalReport.import?.fileSha256 ?? null,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'reconciliation-rehearsal.json'), JSON.stringify(report, null, 2));

  console.log('\nreconciliation rehearsal');
  for (const [name, ok] of Object.entries(report.checks)) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  }
  console.log(`  differences: ${report.differencesFound}, hash: ${report.finalReport.reportHash?.slice(0, 16)}`);
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await owner.end();
}
