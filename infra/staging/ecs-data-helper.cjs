/**
 * Small Node helper to run one-off db-tools staging data/bootstrap commands
 * and read back structured JSON (STAGING_JSON / STAGING_FIXTURE_JSON) cleanly.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function runStagingCommand(command, { env = {}, timeoutSec = 900 } = {}) {
  const outPath = path.join(os.tmpdir(), `hrms-stg-helper-${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e6)}.json`);
  const args = [
    path.join(__dirname, 'ecs-run-task.cjs'),
    '--command', command,
    '--out', outPath,
    '--timeout', String(timeoutSec),
  ];
  for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: (timeoutSec + 120) * 1000,
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  let data = null;
  if (fs.existsSync(outPath)) {
    try { data = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch {}
    try { fs.unlinkSync(outPath); } catch {}
  }
  return { exitCode: r.status ?? 1, data, stdout: r.stdout || '', stderr: r.stderr || '' };
}

module.exports = { runStagingCommand };
