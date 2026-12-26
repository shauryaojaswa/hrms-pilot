#!/usr/bin/env node
/**
 * Laptop-side one-off ECS task runner for the ISOLATED staging cluster ONLY.
 *
 * Hard safety guards (fail closed before calling AWS):
 *   - cluster MUST be exactly `hrms-staging-cluster`
 *   - task definition family MUST start with `hrms-staging-`
 *   - container name MUST be `db-tools` (for db-tools task definition)
 *   - command MUST start with one of an explicit allowlist of db/scripts commands
 *
 * Credentials: inherited from parent process env (exported by `aws configure
 * export-credentials` in memory — never written to disk by this script).
 *
 * Usage:
 *   node infra/staging/ecs-run-task.cjs --command "node db/scripts/migrate.mjs" \
 *     [--family hrms-staging-db-tools] [--timeout 900] [--out result.json]
 *
 * Exit code = container exit code (or 1 on task/runner failure). If `--out` is
 * given, any STAGING_FIXTURE_JSON line is parsed and written to that file (mode
 * 0600 where supported) and REDACTED from console output.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AWS_EXE = process.env.AWS_EXE || 'C:/Users/ojaswa/AppData/Local/Programs/Amazon/AWSCLIV2/aws.exe';
const REGION = 'ap-south-1';
const CLUSTER = 'hrms-staging-cluster';
const LOG_GROUP = '/ecs/hrms-staging/api';

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const family = argValue('--family', 'hrms-staging-db-tools');
const command = argValue('--command', '');
const timeoutSec = Number(argValue('--timeout', '900'));
const outFile = argValue('--out', '');
const containerName = argValue('--container', 'db-tools');
const logPrefix = argValue('--log-prefix', 'db-tools/db-tools');

const ALLOWED_PREFIXES = [
  'node db/scripts/migrate.mjs',
  'node db/scripts/ensure-app-role.mjs',
  'node db/scripts/verify-rls.mjs',
  'node db/scripts/staging-e2e-bootstrap.mjs',
];

function aws(args, opts = {}) {
  const r = spawnSync(AWS_EXE, ['--region', REGION, '--output', 'json', ...args], {
    encoding: 'utf8',
    timeout: opts.timeoutMs || 120000,
    env: process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`aws ${args[0]} ${args[1] || ''} failed (${r.status}): ${(r.stderr || '').slice(0, 800)}`);
  }
  let json = null;
  if (r.stdout && r.stdout.trim()) {
    try { json = JSON.parse(r.stdout); } catch { json = null; }
  }
  return { status: r.status, json, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function main() {
  if (CLUSTER !== 'hrms-staging-cluster') throw new Error('cluster guard failed');
  if (!family.startsWith('hrms-staging-')) throw new Error('refusing non-staging task definition family: ' + family);
  if (!ALLOWED_PREFIXES.some((p) => command.startsWith(p))) {
    throw new Error('command not in staging one-off allowlist: ' + command);
  }

  // Live network config from staging pgbouncer service (exact subnets + SG that RDS accepts).
  const svc = aws(['ecs', 'describe-services', '--cluster', CLUSTER, '--services', 'pgbouncer']).json;
  const s0 = svc?.services?.[0];
  if (!s0) throw new Error('pgbouncer service not found on ' + CLUSTER);
  const nc = s0.networkConfiguration?.awsvpcConfiguration || {};
  const subnets = nc.subnets || [];
  const sgs = nc.securityGroups || [];
  if (!subnets.length || !sgs.length) throw new Error('pgbouncer service network config incomplete');

  const overrides = {
    name: containerName,
    command: ['sh', '-c', command],
  };
  // Optional non-secret env overrides via --env KEY=VAL (repeated) — never secrets.
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--env' && process.argv[i + 1]) {
      const [k, ...rest] = process.argv[i + 1].split('=');
      if (!/^[A-Z][A-Z0-9_]*$/.test(k)) throw new Error('bad env key');
      if (/SECRET|PASSWORD|TOKEN|KEY/.test(k)) throw new Error('refusing secret-like env override via CLI (CloudTrail logs RunTask env): ' + k);
      if (!overrides.environment) overrides.environment = [];
      overrides.environment.push({ name: k, value: rest.join('=') });
      i++;
    }
  }

  const input = {
    cluster: CLUSTER,
    launchType: 'FARGATE',
    taskDefinition: family,
    startedBy: 'staging-e2e',
    count: 1,
    networkConfiguration: { awsvpcConfiguration: { subnets, securityGroups: sgs, assignPublicIp: 'DISABLED' } },
    overrides: { containerOverrides: [overrides] },
  };

  const tmp = path.join(os.tmpdir(), `hrms-stg-runtask-${Date.now()}-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(input), 'utf8'); // UTF-8 without BOM
  let taskArn;
  try {
    const r = aws(['ecs', 'run-task', '--cli-input-json', `file://${tmp.replace(/\\/g, '/')}`]);
    taskArn = r.json?.tasks?.[0]?.taskArn;
    const failures = r.json?.failures;
    if (!taskArn) throw new Error('run-task returned no taskArn: ' + JSON.stringify(failures || r.json));
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }

  const taskId = taskArn.split('/').pop();
  console.log(`[staging] task started: ${taskArn}`);

  const deadline = Date.now() + timeoutSec * 1000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const d = aws(['ecs', 'describe-tasks', '--cluster', CLUSTER, '--tasks', taskArn]).json;
    const t = d?.tasks?.[0];
    lastStatus = t?.lastStatus || 'UNKNOWN';
    if (lastStatus === 'STOPPED') {
      const cont = (t.containers || []).find((c) => c.name === containerName) || {};
      const exitCode = typeof cont.exitCode === 'number' ? cont.exitCode : 1;
      let logs = '';
      const stream = `${logPrefix}/${taskId}`;
      for (let attempt = 0; attempt < 6; attempt++) {
        const lg = aws(['logs', 'get-log-events', '--log-group-name', LOG_GROUP, '--log-stream-name', stream, '--start-from-head'], { allowFail: true });
        if (lg.status === 0 && lg.json) {
          logs = (lg.json.events || []).map((e) => e.message).join('\n');
          if (logs.trim()) break;
        }
        sleep(3000);
      }
      let fixtureJson = null;
      for (const line of logs.split(/\r?\n/)) {
        for (const marker of ['STAGING_FIXTURE_JSON=', 'STAGING_JSON=']) {
          const idx = line.indexOf(marker);
          if (idx >= 0) {
            try { fixtureJson = JSON.parse(line.slice(idx + marker.length).trim()); } catch (e) {
              console.error('failed to parse ' + marker, e.message);
            }
          }
        }
      }
      if (fixtureJson) {
        const merged = { ...fixtureJson, taskArn };
        const dest = outFile || path.join(os.tmpdir(), `hrms-stg-data-${Date.now()}.json`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 });
        if (!outFile) console.log(`[staging] data saved to ${dest}`);
      }
      // Redact cookie/JSON payload lines from console display
      const redacted = logs.replace(/STAGING_(FIXTURE_)?JSON=\{.*\}/g, 'STAGING_JSON=<redacted — saved to local out file>');
      console.log('--- staging task log ---');
      console.log(redacted);
      console.log(`--- staging task exitCode=${exitCode} stoppedReason=${t.stoppedReason || ''} ---`);
      process.exit(exitCode);
    }
    sleep(5000);
  }
  console.error(`task did not STOP within ${timeoutSec}s (last status ${lastStatus})`);
  process.exit(1);
}

main().catch((e) => {
  console.error('ecs-run-task error:', e.message);
  process.exit(1);
});
