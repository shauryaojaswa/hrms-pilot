import { writeFileSync, readdirSync, readFileSync, openSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

/**
 * One tenant per journey.
 *
 * A shared tenant let one journey's leftovers break another: the payroll
 * journey runs "everybody on the payroll", so a half-finished employee from
 * the attendance journey refused the whole month's run. Each spec now gets
 * its own tenant, with its own legal entity and work location.
 *
 * The tenants are provisioned over the owner connection (not `docker exec`),
 * so the suite runs the same way on a laptop and in CI.
 */
const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API_BASE = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const WEB_BASE = process.env.E2E_WEB_BASE ?? 'http://localhost:3001';

/**
 * Refuse to run the journeys against a bundle made for a different auth mode.
 *
 * `NEXT_PUBLIC_AUTH_MODE` is baked into the bundle at BUILD time, and the
 * journeys sign in through the dev form (tenant/user/roles in localStorage).
 * A bundle built for a deployment is `jwt`: its login page shows "Continue
 * with your work account" and has no such field, so every journey times out
 * at the default two minutes waiting for a field that is not rendered.
 *
 * That is what happened on 20 December - and it looked exactly like a product
 * failure. It was a STALE SERVER: `reuseExistingServer` kept a web server
 * from an earlier run, so the corrected build and the corrected environment
 * were never applied, and 26 journeys died at 2.1 minutes each.
 *
 * The check is on the page the journeys actually fill, so it catches every
 * way of arriving at the wrong bundle: a stale server, a deployment build, or
 * a missing environment variable. A silent wrong test is worse than a loud
 * refusal to run.
 */
async function assertTheSignInPageIsTheOneTheJourneysUse(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let html = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${WEB_BASE}/login`);
      if (res.ok) {
        html = await res.text();
        break;
      }
    } catch {
      /* the server is not up yet */
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  if (!html) {
    throw new Error(
      `[global-setup] nothing answered on ${WEB_BASE}/login, so the journeys cannot run`,
    );
  }
  // The dev sign-in form carries the tenant field. A `jwt` bundle replaces the
  // whole form with a link to the hosted identity provider.
  if (!/tenant/i.test(html)) {
    throw new Error(
      [
        `[global-setup] the sign-in page on ${WEB_BASE} is NOT the dev sign-in form,`,
        'so the journeys would time out waiting for a field that is never rendered.',
        '',
        'This bundle was built (or this server was started) with NEXT_PUBLIC_AUTH_MODE=jwt.',
        'The mode is baked in at BUILD time, so:',
        '  1. stop any web server left over from an earlier run (it is reused as-is),',
        '  2. delete apps/web/.next so nothing stale is trusted,',
        '  3. re-run: node apps/web/e2e/ensure-web.mjs builds for `dev` and marks the build.',
        '',
        'Refusing to run 26 journeys that can only fail.',
      ].join('\n'),
    );
  }
}

/**
 * One run's scratch files, named after the run.
 *
 * The context file and the worker log used to have fixed names, so two
 * suites running at the same time shared them: the second setup overwrote the
 * first's tenants out from under its journeys, and the first teardown killed
 * the second's worker. "Two suites pass at once" is the isolation evidence,
 * and it could not be collected while the harness was writing to one shared
 * file. The run id is the setup's own pid, and it travels to the workers
 * through the environment.
 */
export const RUN_ID = process.env.HRMS_E2E_RUN_ID ?? String(process.pid);
process.env.HRMS_E2E_RUN_ID = RUN_ID;

export const CONTEXT_FILE = `.test-context.${RUN_ID}.json`;
export const WORKER_LOG = `.worker.${RUN_ID}.log`;
export const WORKER_PID = `.worker.${RUN_ID}.pid`;

async function waitForApi(timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_BASE}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the API at ${API_BASE} did not become healthy within ${timeoutMs} ms`);
}

/**
 * Starts the payroll worker for the run.
 *
 * The payroll run is computed on the worker, so the journeys need one: the
 * payroll journey creates a run through the UI and waits for the month to be
 * computed. The worker is a background process with no port to probe, so it
 * cannot be a Playwright web server - it is started here and stopped by the
 * global teardown.
 *
 * Its output goes to a file, NOT to /dev/null. The worker used to be spawned
 * with `stdio: 'ignore'`, so a worker that died on startup produced no message
 * anywhere: every journey that needed a run simply timed out, and the only
 * evidence was a PENDING job nobody claimed.
 *
 * `waitForWorker` then proves it is actually polling, so a worker that fails
 * to start fails the suite loudly instead of failing five journeys quietly.
 */
function startWorker(): number | null {
  const logPath = join(__dirname, WORKER_LOG);
  const out = openSync(logPath, 'w');
  // NOT detached. On Windows, a DETACHED child whose stdout is a file handle
  // exits within seconds of starting - measured, not guessed: the worker died
  // at t+7s, the queue stopped being drained, and every journey that needed a
  // payroll run timed out with a PENDING job nobody had claimed. Detached with
  // a pipe, plain with a pipe, and plain with a file all survive; only
  // detached-with-a-file dies.
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'],
    { stdio: ['ignore', out, out], windowsHide: true, cwd: join(__dirname, '..', '..', '..') },
  );
  // unref so the suite's own process is not held open by the worker; the
  // teardown stops it by pid.
  child.unref();
  if (child.pid === undefined) return null;
  writeFileSync(join(__dirname, WORKER_PID), String(child.pid));
  return child.pid;
}

/**
 * Waits until the worker is ALIVE and polling.
 *
 * "worker starting" is not enough: the worker once started, printed that, and
 * died a few seconds later - the queue then stopped being drained and every
 * journey that needed a payroll run timed out with a PENDING job nobody had
 * claimed. The worker now writes a liveness line every fifteen seconds, and
 * the suite waits for one of those: it proves the process is still running,
 * not merely that it once was.
 */
async function waitForWorker(timeoutMs = 45_000): Promise<void> {
  // The SAME run-scoped file the worker writes to. This used to be a
  // hard-coded `.worker.log`, while the worker writes `.worker.<run id>.log`:
  // so the wait read a file the worker never wrote. On a machine where an
  // older run had left a `.worker.log` behind, that stale file still said
  // "worker alive" and the wait passed on it - the suite went green against a
  // DEAD worker. On a clean machine (every CI run) the file did not exist and
  // the wait timed out with the worker saying nothing at all.
  const logPath = join(__dirname, WORKER_LOG);
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(logPath, 'utf8');
      last = text;
      if (text.includes('worker alive')) return;
    } catch {
      /* the file appears once the child writes */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `the payroll worker did not start within ${timeoutMs} ms. It said:\n${last || '(nothing)'}`,
  );
}

export default async function globalSetup() {
  await assertTheSignInPageIsTheOneTheJourneysUse();
  await waitForApi();
  const workerPid = startWorker();
  if (workerPid === null) {
    throw new Error('the payroll worker could not be started');
  }
  console.log(`payroll worker started (pid ${workerPid})`);
  await waitForWorker();
  console.log('payroll worker is alive and polling');

  const e2eDir = __dirname;
  const specs = readdirSync(e2eDir)
    .filter((f) => f.endsWith('.spec.ts'))
    .map((f) => f.replace(/\.spec\.ts$/, ''));

  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  const contexts: Record<string, unknown> = {};

  try {
    for (const name of specs) {
      const tenantName = `e2e_${name}_${Date.now()}`;
      const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
      const tenantId = rows[0].id;

      const userId = randomUUID();
      const roles =
        'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.rules.publish,payroll.export,payroll.bank';

      const headers: Record<string, string> = {
        'x-tenant-id': tenantId,
        'x-user-id': userId,
        'x-roles': roles,
        'content-type': 'application/json',
      };

      const leRes = await fetch(`${API_BASE}/v1/legal-entities`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: `E2E ${name} Legal Entity` }),
      });
      if (!leRes.ok) {
        throw new Error(`legal entity seed failed: ${leRes.status} ${await leRes.text()}`);
      }
      const legalEntity = (await leRes.json()) as { id: string };

      const locRes = await fetch(`${API_BASE}/v1/work-locations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          entityId: legalEntity.id,
          name: `E2E ${name} MH Location`,
          stateCode: 'MH',
        }),
      });
      if (!locRes.ok) {
        throw new Error(`location seed failed: ${locRes.status} ${await locRes.text()}`);
      }
      const location = (await locRes.json()) as { id: string };

      contexts[name] = {
        tenantId,
        userId,
        roles,
        legalEntityId: legalEntity.id,
        locationId: location.id,
      };
    }
  } finally {
    await owner.end();
  }

  writeFileSync(join(e2eDir, CONTEXT_FILE), JSON.stringify(contexts, null, 2));
  process.env.E2E_CTX = JSON.stringify(contexts);
}
