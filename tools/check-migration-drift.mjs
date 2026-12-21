// Do the migration files in the repo still hash to what was APPLIED?
//
// A migration that is applied and then edited leaves production and the
// repository disagreeing, and `migrate.mjs` refuses to run on a checksum
// mismatch. This compares every applied checksum against the file on disk.
// Usage: node tools/check-migration-drift.mjs <applied-checksums.txt>
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'db/migrations';
const applied = new Map(
  readFileSync(process.argv[2], 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(' ');
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    }),
);

let drift = 0;
let missing = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  const sql = readFileSync(join(dir, file), 'utf8');
  const hash = createHash('sha256').update(sql).digest('hex');
  const was = applied.get(file);
  if (!was) {
    console.log(`NEW      ${file} (not applied anywhere yet)`);
    missing++;
    continue;
  }
  if (was !== hash) {
    console.log(`DRIFTED  ${file}\n         applied ${was.slice(0, 16)}\n         on disk ${hash.slice(0, 16)}`);
    drift++;
  }
}
console.log(`\n${drift} drifted, ${missing} new.`);
if (drift) process.exit(1);
