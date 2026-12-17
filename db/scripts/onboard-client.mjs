#!/usr/bin/env node
// Onboard a client from a spreadsheet, through the real API.
//
//   node db/scripts/onboard-client.mjs --name "Acme Pvt Ltd" --csv exports/acme.csv [--dry-run]
//
// What it does, in the order a real onboarding goes:
//   1. provisions the tenant (platform role — the only step that is not tenant-scoped),
//   2. creates the legal entity and a work location for every state in the file,
//   3. imports the employees, salary versions and attendance through the API's
//      bulk-import endpoint — the same path the UI uses.
//
// The CSV is the greytHR/Keka/Excel shape: employee_code, name, date of joining,
// date of birth, gender, state code, CTC (rupees), and optionally attendance rows
// (date, status, worked minutes, OT minutes).
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const clientName = arg('name', 'Demo Company');
const csvPath = arg('csv');
const dryRun = flag('dry-run');
// 127.0.0.1, not localhost: Node resolves localhost to ::1 first and the API
// binds IPv4 only.
const apiBase = arg('api', process.env.API_BASE_URL ?? 'http://127.0.0.1:3000');
const ownerUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

if (!csvPath) {
  console.error('usage: node db/scripts/onboard-client.mjs --name "Client" --csv file.csv [--dry-run]');
  process.exit(1);
}

const csv = await readFile(csvPath, 'utf8');
const rows = parseCsv(csv);
if (rows.length === 0) {
  console.error('the file has no data rows');
  process.exit(1);
}
const header = rows[0].map((h) => h.trim().toLowerCase());
const data = rows.slice(1).filter((r) => r.some((cell) => cell.trim() !== ''));
const value = (row, ...names) => {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) return (row[index] ?? '').trim();
  }
  return '';
};

const employees = new Map();
for (const row of data) {
  const code = value(row, 'employee_code', 'employee code', 'emp code', 'code');
  if (!code) continue;
  if (!employees.has(code)) {
    employees.set(code, {
      employeeCode: code,
      name: value(row, 'name', 'employee name', 'full name'),
      dateOfJoining: value(row, 'date_of_joining', 'date of joining', 'doj'),
      dateOfBirth: value(row, 'date_of_birth', 'date of birth', 'dob'),
      gender: (value(row, 'gender') || 'MALE').toUpperCase(),
      stateCode: (value(row, 'state_code', 'state code', 'state') || 'MH').toUpperCase(),
      ctc: value(row, 'ctc', 'annual ctc', 'ctc_paise'),
    });
  }
}
const states = [...new Set([...employees.values()].map((e) => e.stateCode))];

console.log(`file:  ${csvPath}`);
console.log(`rows:  ${data.length} → ${employees.size} employees in ${states.length} state(s): ${states.join(', ')}`);
if (dryRun) {
  console.log('dry run — nothing was created');
  process.exit(0);
}

const db = new pg.Client({ connectionString: ownerUrl });
await db.connect();
let tenantId;
try {
  const existing = await db.query(`SELECT id FROM tenants WHERE name = $1`, [clientName]);
  if (existing.rows.length > 0) {
    tenantId = existing.rows[0].id;
    console.log(`tenant: ${tenantId} (existing)`);
  } else {
    tenantId = (await db.query(`SELECT provision_tenant($1) AS id`, [clientName])).rows[0].id;
    console.log(`tenant: ${tenantId} (created)`);
  }

  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-user-id': '00000000-0000-4000-8000-000000000001',
    'x-roles': 'hr.view,hr.write,payroll.run,payroll.view,payroll.approve,payroll.export',
  };

  // The legal entity: reuse the one this client already has (re-running the
  // script must not fail with a duplicate-key error).
  const existingEntities = await (
    await fetch(`${apiBase}/v1/legal-entities`, { headers })
  ).json();
  const entities = existingEntities.items ?? existingEntities;
  let entity = Array.isArray(entities)
    ? entities.find((e) => e.name === clientName)
    : undefined;
  if (!entity) {
    const entityRes = await fetch(`${apiBase}/v1/legal-entities`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: clientName }),
    });
    if (!entityRes.ok) throw new Error(`legal entity failed: ${entityRes.status} ${await entityRes.text()}`);
    entity = await entityRes.json();
  }

  // One work location per state, reused if it already exists.
  const existingLocations = await (
    await fetch(`${apiBase}/v1/work-locations`, { headers })
  ).json();
  const locations = existingLocations.items ?? existingLocations;
  for (const state of states) {
    const already = Array.isArray(locations)
      ? locations.find((l) => l.entityId === entity.id && l.stateCode === state)
      : undefined;
    if (already) continue;
    const locRes = await fetch(`${apiBase}/v1/work-locations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entityId: entity.id, name: `${state} office`, stateCode: state }),
    });
    if (!locRes.ok) throw new Error(`work location failed: ${locRes.status} ${await locRes.text()}`);
  }

  const importRes = await fetch(`${apiBase}/v1/importers/excel`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ csv }),
  });
  const imported = await importRes.text();
  console.log(`import: ${importRes.status} ${imported.slice(0, 400)}`);
  console.log('');
  console.log('next steps');
  console.log(`  tenant_id : ${tenantId}`);
  console.log('  sign in at http://localhost:3001/login with that tenant id');
  console.log('  then run a payroll for the period the file covers');
} finally {
  await db.end();
}

/** Minimal RFC 4180 CSV parser (quoted fields, CRLF, doubled quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
