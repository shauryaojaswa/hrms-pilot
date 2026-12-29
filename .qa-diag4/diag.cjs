// Pull exact API request log timeline for 11:00-11:25 UTC (non-health) -> result.json artifact.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const W = '/tmp/diag4'; fs.mkdirSync(W, { recursive: true });
function aws(args, obj) {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  try {
    if (obj !== undefined) {
      fs.writeFileSync(W + '/in.json', JSON.stringify(obj));
      const o = execFileSync('aws', [...a, '--cli-input-json', `file://${W}/in.json`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      return o.trim() ? JSON.parse(o) : null;
    }
    const o = execFileSync('aws', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return o.trim() ? JSON.parse(o) : null;
  } catch (e) { return { __err: String(e.stderr || e.message).slice(0, 200) }; }
}
try {
  const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0].taskDefinition]).taskDefinition;
  const lg = apiTd.containerDefinitions.find((c) => c.name === 'api').logConfiguration.options['awslogs-group'];
  const startTime = new Date('2026-12-29T11:00:00Z').getTime();
  const endTime = new Date('2026-12-29T11:25:00Z').getTime();
  const out = [];
  for (const fp of ['"request completed"', '"error"', '"warn"']) {
    let nextToken = undefined, pages = 0, cnt = 0;
    while (pages < 30) {
      const params = { logGroupName: lg, startTime, endTime, filterPattern: fp, limit: 1000 };
      if (nextToken) params.nextToken = nextToken;
      const r = aws(['logs', 'filter-log-events'], params);
      const ev = r?.events || [];
      for (const e of ev) {
        const msg = String(e.message || '').replace(/\s+/g, ' ');
        if (msg.includes('"/health') || msg.includes('health/ready')) continue;
        out.push({ ts: new Date(e.timestamp).toISOString(), msg: msg.slice(0, 400) });
        cnt++;
      }
      pages++;
      if (!r?.nextToken || ev.length === 0) break;
      nextToken = r.nextToken;
    }
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  // Compact error/warn summary and request completed summary
  const reqs = out.filter((x) => x.msg.includes('request completed')).map((x) => {
    try { const j = JSON.parse(x.msg.slice(x.msg.indexOf('{'))); return `${x.ts.slice(11,19)} ${j.method} ${j.path} ${j.status} ${j.durationMs}ms`; } catch { return x.ts.slice(11,19) + ' ' + x.msg.slice(0, 120); }
  });
  const errs = out.filter((x) => !x.msg.includes('request completed')).map((x) => `${x.ts.slice(11,19)} ${x.msg.slice(0, 220)}`);
  fs.writeFileSync(W + '/result.json', JSON.stringify({ requestCount: reqs.length, errorCount: errs.length, reqs, errs: errs.slice(0, 120) }, null, 2));
  console.log('DIAG4_DONE reqs=' + reqs.length + ' errs=' + errs.length);
} catch (e) {
  fs.writeFileSync(W + '/result.json', JSON.stringify({ fatal: String(e.message) }, null, 2));
}
process.exit(0);
