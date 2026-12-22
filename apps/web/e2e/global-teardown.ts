import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * The run's own worker files.
 *
 * The names are run-scoped for the same reason the context file is: two
 * suites at the same time must not kill each other's worker or read each
 * other's log. The run id is the one the global setup set.
 */
const RUN_ID = process.env.HRMS_E2E_RUN_ID ?? String(process.pid);
const PID_PATH = join(__dirname, `.worker.${RUN_ID}.pid`);
const LOG_PATH = join(__dirname, `.worker.${RUN_ID}.log`);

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
        console.log("the worker's last errors:");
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
      if (process.platform === 'win32') {
        // taskkill /T also takes the children - the worker is started through
        // tsx, which is itself a process.
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        // taskkill does not exist on Linux, so the CI runner never stopped its
        // worker: the teardown threw the error away and the worker kept
        // polling the database until the runner was torn down.
        //
        // The positive pid, not the process group: the worker is started
        // through tsx and is NOT detached, so it shares the suite's process
        // group and `-pid` would signal the group. tsx relays SIGTERM to the
        // node process it started, and the worker shuts down cleanly on it.
        process.kill(pid, 'SIGTERM');
      }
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
