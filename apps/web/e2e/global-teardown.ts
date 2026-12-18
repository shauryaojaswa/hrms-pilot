import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Stops the worker the setup started, and says what it did.
 *
 * The payroll run is computed on the worker, so the journeys need one. It is
 * started by the global setup (a background process, not a web server) and
 * stopped here, so a test run does not leave a worker polling the database.
 *
 * The summary matters: a worker that never claimed a job makes every journey
 * that needs a run time out with no other evidence, and the evidence - "this
 * worker finished N jobs" - is exactly what tells them apart.
 */
const PID_PATH = join(__dirname, '.worker.pid');
const LOG_PATH = join(__dirname, '.worker.log');

export default async function globalTeardown() {
  if (existsSync(LOG_PATH)) {
    try {
      const text = readFileSync(LOG_PATH, 'utf8');
      const done = (text.match(/"msg":"worker job done"/g) ?? []).length;
      const failed = (text.match(/"msg":"worker job failed"/g) ?? []).length;
      console.log(`payroll worker: ${done} job(s) done, ${failed} failed`);
      const errors = text
        .split('\n')
        .filter((l) => l.includes('"level":"error"'))
        .slice(-3);
      if (errors.length > 0) {
        console.log('the worker's last errors:');
        for (const line of errors) console.log(`  ${line.slice(0, 400)}`);
      }
      if (done === 0 && failed === 0) {
        console.log(
          'WARNING: the worker finished no jobs. Any journey that waits for a payroll run was waiting for this.',
        );
      }
    } catch {
      /* no log to read */
    }
  }

  if (!existsSync(PID_PATH)) return;
  const pid = Number(readFileSync(PID_PATH, 'utf8').trim());
  if (Number.isFinite(pid) && pid > 0) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* it already exited */
    }
  }
  try {
    unlinkSync(PID_PATH);
  } catch {
    /* nothing to clean */
  }
}
