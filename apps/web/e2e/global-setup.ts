import { execFileSync } from 'node:child_process';
import { writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * One tenant per journey.
 *
 * A shared tenant let one journey's leftovers break another: the payroll
 * journey runs "everybody on the payroll", so a half-finished employee from
 * the attendance journey refused the whole month's run. Each spec now gets
 * its own tenant, with its own legal entity and work location.
 */
export default async function globalSetup() {
  const e2eDir = __dirname;
  const specs = readdirSync(e2eDir)
    .filter((f) => f.endsWith('.spec.ts'))
    .map((f) => f.replace(/\.spec\.ts$/, ''));

  const contexts: Record<string, unknown> = {};

  for (const name of specs) {
    const tenantName = `e2e_${name}_${Date.now()}`;
    const tenantId = execFileSync(
      'docker',
      ['exec', 'hrms-db', 'psql', '-U', 'postgres', '-d', 'hrms', '-tAc', `SELECT provision_tenant('${tenantName}');`],
      { encoding: 'utf8' },
    ).trim();

    const userId = randomUUID();
    const roles = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.rules.publish,payroll.export,payroll.bank';

    const headers: Record<string, string> = {
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': roles,
      'content-type': 'application/json',
    };

    const leRes = await fetch('http://localhost:3000/v1/legal-entities', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: `E2E ${name} Legal Entity` }),
    });
    if (!leRes.ok) throw new Error(`legal entity seed failed: ${leRes.status} ${await leRes.text()}`);
    const legalEntity = (await leRes.json()) as { id: string };

    const locRes = await fetch('http://localhost:3000/v1/work-locations', {
      method: 'POST',
      headers,
      body: JSON.stringify({ entityId: legalEntity.id, name: `E2E ${name} MH Location`, stateCode: 'MH' }),
    });
    if (!locRes.ok) throw new Error(`location seed failed: ${locRes.status} ${await locRes.text()}`);
    const location = (await locRes.json()) as { id: string };

    contexts[name] = { tenantId, userId, roles, legalEntityId: legalEntity.id, locationId: location.id };
  }

  writeFileSync(join(e2eDir, '.test-context.json'), JSON.stringify(contexts, null, 2));
  process.env.E2E_CTX = JSON.stringify(contexts);
}
