#!/usr/bin/env node
/**
 * The parallel-run kit: take an incumbent's OWN payroll file and prove the two
 * runs agree, to the paisa, with every difference explained.
 *
 * This is the pilot's gate, and the incumbent's file is not in OUR format. Its
 * component columns are named the way their vendor names them ("Basic Salary",
 * "PF Contribution", "ESI"), their amounts may be in rupees, and its employee
 * codes are theirs. So the tool does three things, in order, and refuses to
 * skip any of them:
 *
 *   1. PROFILE   the file against our run: which of our components does it
 *                cover, which does it not, and which of ITS columns we do
 *                not recognise. Printed before anything is imported, because a
 *                file that is compared under the wrong names compares NOTHING
 *                and looks like agreement.
 *   2. MAP      translate their column names into ours with a mapping file,
 *                and their rupees into paise.
 *   3. COMPARE  import, compare, classify every difference with the rules
 *                file, and write the signed report.
 *
 * It exits NON-ZERO when any difference is unexplained. That is the gate:
 * "two parallel cycles finish with zero unexplained differences".
 *
 * Usage:
 *   node tools/reconcile-incumbent.mjs --run <runId> --file <their.csv> \
 *     [--api http://localhost:3000] [--tenant <id>] [--user <id>] \
 *     [--roles hr.view,payroll.view,payroll.approve] \
 *     [--map mapping.json] [--rules rules.json] [--out report.json] [--dry-run]
 *
 * --dry-run does the profiling and the mapping and writes the mapped file, but
 * imports nothing: run it first, read the coverage, and only then compare.
 *
 * The mapping file maps THEIR column name to OUR component code:
 *   { "Basic Salary": "BASIC", "PF Contribution": "PF_EMPLOYER_EPF" }
 *
 * The rules file classifies differences:
 *   { "rules": [
 *       { "componentCode": "PF_EMPLOYER_EPF",
 *         "classification": "RULE",
 *         "note": "The incumbent withheld EPF on a day the sheet says the employee worked." }
 *     ] }
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function flag(name) {
  return argv.includes(`--${name}`);
}

const API = (arg('api', process.env.E2E_API_BASE ?? 'http://localhost:3000')).replace(/\/$/, '');
const RUN_ID = arg('run');
const FILE = arg('file');
const TENANT = arg('tenant', process.env.TENANT_ID ?? '');
const USER = arg('user', process.env.USER_ID ?? '');
const ROLES = arg('roles', 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve');
const MAP_FILE = arg('map');
const RULES_FILE = arg('rules');
const OUT = arg('out', 'reconciliation-report.json');
const DRY_RUN = flag('dry-run');

if (!RUN_ID || !FILE) {
  console.error('usage: node tools/reconcile-incumbent.mjs --run <runId> --file <their.csv> [options]');
  process.exit(2);
}
if (!TENANT || !USER) {
  console.error('--tenant and --user are required (the identity the comparison runs as)');
  process.exit(2);
}

const headers = {
  'content-type': 'application/json',
  'x-tenant-id': TENANT,
  'x-user-id': USER,
  'x-roles': ROLES,
};

// ── CSV ────────────────────────────────────────────────────────────────────
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false;
      } else cur += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/**
 * A money amount, found by PATTERN rather than by a name I typed.
 *
 * The report says "ourPaisa". A tool that hard-codes "ourPaise" gets undefined
 * for every difference - and a money report that prints undefined for every row
 * is worse than one that fails. So the amount is matched by pattern, and its
 * absence is an error, never a blank.
 */
function amountOf(source, prefix) {
  if (!source || typeof source !== 'object') {
    throw new Error('the report did not carry the amounts');
  }
  const key = Object.keys(source).find(
    (k) => new RegExp('^' + prefix, 'i').test(k) && /paisa|paise/i.test(k),
  );
  if (key === undefined) {
    throw new Error(
      'the report has no "' + prefix + '..." amount. It carried: ' + Object.keys(source).join(', '),
    );
  }
  const value = source[key];
  if (value === undefined || value === null || value === '') {
    throw new Error('the report\'s "' + key + '" is empty - a difference with no amount is not a report');
  }
  return String(value);
}

/** A JSON file, BOM and all. */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function readCsv(text) {
  // A BOM is invisible and breaks everything: Excel writes one before every
  // csv it exports - and the incumbent's file comes out of Excel - so the
  // first column would be "\uFEFFEmployee Code" and match nothing.
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error('the file is empty');
  const header = splitCsvLine(lines[0]);
  const records = lines.slice(1).map(splitCsvLine);
  for (const [i, r] of records.entries()) {
    if (r.length !== header.length) {
      throw new Error(`row ${i + 2} has ${r.length} columns, the header has ${header.length}`);
    }
  }
  return { header, records };
}

/** A column name reduced to something comparable: lower case, words separated. */
function normalise(column) {
  return String(column)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** A column name in our vocabulary: the suffix says the unit, the rest is the code. */
function ourCode(column) {
  return normalise(column).replace(/_(paisa|rupees|rupee)$/, '').toUpperCase();
}

/**
 * The unit a column is in.
 *
 * "rupees" is a guess with a hundred-fold consequence: reading rupees as paise
 * multiplies every amount by 100 and every comparison is noise. So the unit is
 * taken from the column name when the name states it, from the mapping file
 * when it does not, and is reported as UNKNOWN otherwise - and the tool
 * refuses to import until it is known.
 */
function unitOf(column, mapped) {
  if (mapped && typeof mapped === 'object' && typeof mapped.unit === 'string') {
    const u = mapped.unit.toLowerCase();
    if (u.startsWith('rupee') || u === 'rs' || u === 'inr') return 'rupees';
    if (u.startsWith('paisa') || u === 'p' || u === 'ps') return 'paise';
  }
  const n = normalise(column);
  if (/(^|_)(rupees|rupee|rs|inr)($|_)/.test(n)) return 'rupees';
  if (/(^|_)(paise|paisa)($|_)/.test(n)) return 'paise';
  return 'unknown';
}

/** The amount as paise, or null when it is not an amount. */
function toPaise(raw, rupees) {
  const v = String(raw ?? '').trim();
  if (v === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(v)) return null;
  if (!rupees) return BigInt(v);
  // Rupees to paise, exactly: 1234.56 rupees is 123456 paise.
  const negative = v.startsWith('-');
  const body = negative ? v.slice(1) : v;
  const [whole = '0', frac = ''] = body.split('.');
  const paise = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  return negative ? -paise : paise;
}

// ── our side ───────────────────────────────────────────────────────────────
async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, { method: options.method ?? 'GET', headers, body: options.body });
  const text = await res.text();
  let json = null;
  try { json = text.length > 0 ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) {
    throw new Error(`${options.method ?? 'GET'} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  return json;
}

const run = await api(`/v1/payroll/runs/${RUN_ID}`);
const ourResults = run?.results ?? run?.statements ?? [];
const ourComponents = new Set();
for (const r of ourResults) {
  for (const l of r.lines ?? []) {
    if (l.code) ourComponents.add(l.code);
    if (l.componentCode) ourComponents.add(l.componentCode);
  }
}
const ourEmployeeCodes = new Set(
  ourResults.map((r) => r.employeeCode ?? r.employeeId).filter(Boolean),
);

// ── their side ─────────────────────────────────────────────────────────────
const text = readFileSync(FILE, 'utf8');
const { header, records } = readCsv(text);
const norm = header.map(normalise);

// Which column is the employee, which is the gross, which is the net? The
// file is the INCUMBENT's, so its names are theirs: "Employee Code", "Gross
// (Rs)", "Total Earnings". Match on the words, not on our spelling.
const amountLike = (i) => records.some((r) => toPaise(r[i], false) !== null);
let codeIdx = norm.findIndex((n, i) => /emp|employee|staff|worker/.test(n) && !amountLike(i));
if (codeIdx < 0) codeIdx = norm.findIndex((n, i) => /code/.test(n) && !amountLike(i));
if (codeIdx < 0) codeIdx = norm.findIndex((n, i) => !amountLike(i));
if (codeIdx < 0) throw new Error('no employee-code column could be identified in the file');
let grossIdx = norm.findIndex((n, i) => i !== codeIdx && /gross|earnings|total_pay/.test(n));
if (grossIdx < 0) grossIdx = norm.findIndex((n, i) => i !== codeIdx && amountLike(i));
let netIdx = norm.findIndex((n, i) => i !== codeIdx && i !== grossIdx && /net|take_home/.test(n));
if (netIdx < 0) netIdx = norm.findIndex((n, i) => i !== codeIdx && i !== grossIdx && amountLike(i));
if (grossIdx < 0) throw new Error('no gross column could be identified in the file');
if (netIdx < 0) throw new Error('no net column could be identified in the file');

const mapping = MAP_FILE ? readJson(MAP_FILE) : {};
/** The mapping may say a code, or a code AND the unit. */
function mappedFor(column) {
  const raw = mapping[column];
  if (raw !== undefined && raw !== null) return raw;
  return mapping[ourCode(column)] ?? null;
}
const theirEmployeeCodes = new Set(records.map((r) => r[codeIdx]).filter(Boolean));

// ── 1. PROFILE ────────────────────────────────────────────────────────────
const profile = {
  file: FILE,
  rows: records.length,
  columns: header.length,
  ourRun: { id: RUN_ID, employees: ourResults.length, components: [...ourComponents].sort() },
  employeeCodes: {
    theirs: theirEmployeeCodes.size,
    ours: ourEmployeeCodes.size,
    onlyTheirs: [...theirEmployeeCodes].filter((c) => !ourEmployeeCodes.has(c)).slice(0, 20),
    onlyOurs: [...ourEmployeeCodes].filter((c) => !theirEmployeeCodes.has(c)).slice(0, 20),
  },
  components: [],
  units: [],
};
for (let i = 0; i < header.length; i++) {
  if (i === codeIdx || i === grossIdx || i === netIdx) continue;
  const raw = ourCode(header[i]);
  const mapped = mappedFor(header[i]);
  const code = typeof mapped === 'string' ? mapped : (mapped?.code ?? null);
  const recognised = code !== null || ourComponents.has(raw);
  const unit = unitOf(header[i], mapped);
  profile.components.push({
    theirColumn: header[i],
    ourCode: code ?? raw,
    recognised,
    unit,
  });
  profile.units.push({ column: header[i], unit });
}
const covered = profile.components.filter((c) => c.recognised).map((c) => c.ourCode);
profile.coverage = {
  oursTotal: ourComponents.size,
  coveredByFile: new Set(covered).size,
  oursNotInFile: [...ourComponents].filter((c) => !covered.includes(c)).sort(),
  fileColumnsNotRecognised: profile.components.filter((c) => !c.recognised).map((c) => c.theirColumn),
  unitsUnknown: profile.units.filter((u) => u.unit === 'unknown').map((u) => u.column),
};

console.log('--- the incumbent file, against our run -------------------------');
console.log(`rows              ${profile.rows}`);
console.log(`employees theirs  ${profile.employeeCodes.theirs}   ours ${profile.employeeCodes.ours}`);
if (profile.employeeCodes.onlyTheirs.length) {
  console.log(`  only in their file (we have no such employee): ${profile.employeeCodes.onlyTheirs.join(', ')}`);
}
if (profile.employeeCodes.onlyOurs.length) {
  console.log(`  only in our run (their file has no such employee): ${profile.employeeCodes.onlyOurs.join(', ')}`);
}
console.log(`our components    ${profile.coverage.oursTotal}`);
console.log(`covered by file   ${profile.coverage.coveredByFile}`);
if (profile.coverage.oursNotInFile.length) {
  console.log(`  ours the file does not report: ${profile.coverage.oursNotInFile.join(', ')}`);
}
if (profile.coverage.fileColumnsNotRecognised.length) {
  console.log(`  THEIR columns we do not recognise: ${profile.coverage.fileColumnsNotRecognised.join(', ')}`);
  console.log('  (add them to the mapping file, or they are compared as nothing)');
}
if (profile.coverage.unitsUnknown.length) {
  console.log(`  columns whose unit is unknown: ${profile.coverage.unitsUnknown.join(', ')}`);
  console.log('  (a column with no unit in its name is ambiguous by a factor of 100)');
}

// ── 2. MAP ─────────────────────────────────────────────────────────────────
// The unit of every column must be KNOWN before anything is imported: reading
// rupees as paise multiplies every amount by a hundred, and a comparison
// multiplied by a hundred is not a comparison.
const unitOfColumn = (i) => {
  if (i === codeIdx) return 'code';
  if (i === grossIdx || i === netIdx) {
    const mapped = mappedFor(header[i]);
    return unitOf(header[i], mapped);
  }
  const mapped = mappedFor(header[i]);
  return unitOf(header[i], mapped);
};
const unknownUnits = header
  .map((h, i) => ({ column: h, unit: unitOfColumn(i) }))
  .filter((c) => c.unit === 'unknown');
if (unknownUnits.length > 0 && !DRY_RUN) {
  console.error('\nREFUSING to import: these columns do not say what unit they are in');
  for (const c of unknownUnits) console.error(`  ${c.column}`);
  console.error('\nSay the unit in the mapping file, for example:');
  console.error('  { "Basic Salary": { "code": "BASIC", "unit": "rupees" } }');
  console.error('Or re-run with --dry-run to see the profile without importing.');
  process.exit(3);
}

const mappedHeader = header.map((h, i) => {
  if (i === codeIdx) return 'employee_code';
  if (i === grossIdx) return 'gross_paisa';
  if (i === netIdx) return 'net_paisa';
  const mapped = mappedFor(h);
  const code = typeof mapped === 'string' ? mapped : (mapped?.code ?? ourCode(h));
  return `${code}_paisa`;
});
const mappedRows = records.map((r) =>
  r.map((v, i) => {
    if (i === codeIdx) return v;
    const paise = toPaise(v, unitOfColumn(i) === 'rupees');
    return paise === null ? '' : paise.toString();
  }),
);
const mappedCsv = [mappedHeader.join(','), ...mappedRows.map((r) => r.join(','))].join('\n');
const mappedPath = join(dirname(FILE), `${FILE.split(/[\\/]/).pop()}.mapped.csv`);
writeFileSync(mappedPath, mappedCsv);
console.log(`\nmapped file written: ${mappedPath}`);

if (DRY_RUN) {
  console.log('\n--dry-run: nothing was imported.');
  process.exit(0);
}

// ── 3. COMPARE ─────────────────────────────────────────────────────────────
const importRes = await api('/v1/reconciliation/imports', {
  method: 'POST',
  body: JSON.stringify({ runId: RUN_ID, fileName: FILE.split(/[\\/]/).pop(), csv: mappedCsv }),
});
const importId = importRes.id;
await api(`/v1/reconciliation/imports/${importId}/compare`, { method: 'POST', body: '{}' });
const report = await api(`/v1/reconciliation/imports/${importId}/report`);

// ── classify with the rules file ───────────────────────────────────────────
const rules = RULES_FILE ? (readJson(RULES_FILE).rules ?? []) : [];
let classified = 0;
for (const d of report.differences ?? []) {
  if (d.classification) continue;
  const rule = rules.find(
    (r) =>
      (r.componentCode === undefined || r.componentCode === d.componentCode) &&
      (r.employeeCode === undefined || r.employeeCode === d.employeeCode),
  );
  if (!rule) continue;
  await api(`/v1/reconciliation/differences/${d.id}/classify`, {
    method: 'POST',
    body: JSON.stringify({ classification: rule.classification, note: rule.note }),
  });
  classified += 1;
}
const final = await api(`/v1/reconciliation/imports/${importId}/report`);

const differences = final.differences ?? [];
const unexplained = differences.filter((d) => !d.classification);
const byCode = {};
for (const d of differences) {
  const key = d.classification ?? 'UNEXPLAINED';
  byCode[key] = (byCode[key] ?? 0) + 1;
}

const out = {
  generatedAt: new Date().toISOString(),
  runId: RUN_ID,
  importId,
  sourceFile: FILE,
  mappedFile: mappedPath,
  profile,
  rulesApplied: classified,
  summary: {
    differences: differences.length,
    unexplained: unexplained.length,
    byClassification: byCode,
    totalOurPaise: final.totals ? amountOf(final.totals, 'our') : null,
    totalTheirPaise: final.totals ? amountOf(final.totals, 'their') : null,
    totalDifferencePaise: final.totals ? amountOf(final.totals, 'difference') : null,
    differenceCount: final.totals?.differenceCount ?? differences.length,
  },
  differences,
  reportHash: final.reportHash ?? null,
};
mkdirSync(dirname(OUT) === '.' ? '.' : dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2));

console.log('\n--- the parallel run -------------------------------------------');
console.log(`differences        ${differences.length}`);
console.log(`classified now     ${classified}`);
console.log(`UNEXPLAINED        ${unexplained.length}`);
for (const [k, v] of Object.entries(byCode)) console.log(`  ${k.padEnd(14)} ${v}`);
if (unexplained.length > 0) {
  console.log('\nthe unexplained differences (the gate is zero):');
  for (const d of unexplained.slice(0, 20)) {
    console.log(
      `  ${d.employeeCode} ${d.componentCode}: ours ${amountOf(d, 'our')} theirs ${amountOf(d, 'their')} diff ${amountOf(d, 'difference')}`,
    );
  }
}
console.log(`\nreport written: ${OUT}`);
console.log(`report hash   : ${out.reportHash ?? '(none)'}`);

process.exit(unexplained.length === 0 ? 0 : 1);
