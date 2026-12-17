import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

/**
 * Stops the worker the setup started.
 *
 * The payroll run is computed on the worker, so the journeys need one. It is
 * started by the global setup (a background process, not a web server) and
 * stopped here, so a test run does not leave a worker polling the database.
 */
const PID_PATH = join(__dirname, '.worker.pid');

export default async function globalTeardown() {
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
  void spawn;
}
