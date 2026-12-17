import { writeFileSync, readdirSync } from 'node:fs';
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

async function waitForApi(timeoutMs = 60_000): Promise<void> {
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
 */
function startWorker(): number | null {
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'apps/worker/src/main.ts'],
    { detached: true, stdio: 'ignore', cwd: join(__dirname, '..', '..', '..') },
  );
  child.unref();
  if (child.pid === undefined) return null;
  writeFileSync(join(__dirname, '.worker.pid'), String(child.pid));
  return child.pid;
}

export default async function globalSetup() {
  await waitForApi();
  const workerPid = startWorker();
  if (workerPid !== null) {
    console.log(`payroll worker started (pid ${workerPid})`);
  }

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

  writeFileSync(join(e2eDir, '.test-context.json'), JSON.stringify(contexts, null, 2));
  process.env.E2E_CTX = JSON.stringify(contexts);
}
