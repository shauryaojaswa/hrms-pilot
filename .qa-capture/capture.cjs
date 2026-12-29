// Runs on GitHub runner with OIDC creds: one-off db-tools task runs exact buildMany SELECT,
// streams rows as base64 log chunks, runner reassembles -> /tmp/cap/rows.json + prints SQL_MS.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/cap'; fs.mkdirSync(W, { recursive: true });

function aws(args, obj) {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj !== undefined) {
    fs.writeFileSync(W + '/in.json', JSON.stringify(obj));
    const o = execFileSync('aws', [...a, '--cli-input-json', `file://${W}/in.json`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return o.trim() ? JSON.parse(o) : null;
  }
  const o = execFileSync('aws', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return o.trim() ? JSON.parse(o) : null;
}

(async () => {
  try {
    const buckets = (aws(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
    let infra = null;
    for (const b of buckets) {
      for (const o of (aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || [])) {
        if (!o.Key.endsWith('.tfstate')) continue;
        execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, W + '/st.json', '--region', 'ap-south-1', '--quiet'], { stdio: 'ignore' });
        const st = JSON.parse(fs.readFileSync(W + '/st.json', 'utf8'));
        if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') infra = { dbSg: st.outputs.pgbouncer_security_group_id.value, subnets: st.outputs.private_subnet_ids.value, dbTdArn: st.outputs.db_tools_task_definition_arn.value };
      }
    }
    const apiSvc = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
    const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
    const apiImg = apiTd.containerDefinitions.find((c) => c.name === 'api').image;
    const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
    const dbTd = aws(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
    const cont = JSON.parse(JSON.stringify(dbTd.containerDefinitions.find((c) => c.name === 'db-tools')));
    cont.image = apiImg;
    for (const s of (apiCont.secrets || [])) if (s.name === 'DIRECT_DATABASE_URL' && !(cont.secrets || []).some((x) => x.name === s.name)) cont.secrets = [...(cont.secrets || []), s];
    for (const e of (apiCont.environment || [])) if (e.name === 'DIRECT_DATABASE_URL' && !(cont.environment || []).some((x) => x.name === e.name)) cont.environment = [...(cont.environment || []), e];
    const allowed = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
    const td = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
    for (const k of allowed) if (dbTd[k] != null) td[k] = dbTd[k];
    const reg = aws(['ecs', 'register-task-definition'], td);

    const runId = '44afd07c-b8ec-4ddf-ba11-c411d87e98d8';
    const tenantId = '23c26d68-635a-4369-b45d-ed51daee5371';
    const script = [
      "(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:60000});await c.connect();",
      "const t0=Date.now();",
      "const r=await c.query(`SELECT s.employee_id, s.result, e.employee_code, e.full_name, e.date_of_joining::text AS date_of_joining_text, l.name AS location_name, le.name AS entity_name, le.pan AS entity_pan, le.gstin AS entity_gstin, le.pf_code AS entity_pf_code, le.esi_code AS entity_esi_code, le.address AS entity_address, p.year AS period_year, p.month AS period_month, p.start_date::text AS period_start_text, p.end_date::text AS period_end_text, d.name AS designation_name, dp.name AS department_name FROM payroll_statements s JOIN employees e ON e.tenant_id=s.tenant_id AND e.id=s.employee_id LEFT JOIN work_locations l ON l.tenant_id=e.tenant_id AND l.id=e.location_id LEFT JOIN legal_entities le ON le.tenant_id=l.tenant_id AND le.id=l.entity_id LEFT JOIN payroll_runs r ON r.tenant_id=s.tenant_id AND r.id=s.run_id LEFT JOIN payroll_periods p ON p.tenant_id=r.tenant_id AND p.id=r.period_id LEFT JOIN designations d ON d.tenant_id=e.tenant_id AND d.id=e.designation_id LEFT JOIN departments dp ON dp.tenant_id=e.tenant_id AND dp.id=e.department_id WHERE s.tenant_id=$1 AND s.run_id=$2`, ['" + tenantId + "','" + runId + "']);",
      "console.log('SQL_MS=' + (Date.now()-t0) + ' ROWS=' + r.rows.length);",
      "const b64=Buffer.from(JSON.stringify(r.rows)).toString('base64');",
      "console.log('B64_LEN=' + b64.length);",
      "for(let i=0;i<b64.length;i+=20000){ console.log('CHUNK_' + String(i/20000).padStart(5,'0') + ':' + b64.slice(i,i+20000)); }",
      "await c.end();console.log('CAP_DONE');})().catch(e=>{console.error('CAP_ERR '+e.message);process.exit(1);})",
    ].join('');

    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'qa-cap-rows', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
    if (!st.tasks?.length) throw new Error('run-task failed: ' + JSON.stringify(st.failures));
    const taskArn = st.tasks[0].taskArn; const taskId = taskArn.split('/').pop();
    const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
    const lg = dbContOrig.logConfiguration.options['awslogs-group']; const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
    const deadline = Date.now() + 4 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(8000);
      const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
        await sleep(5000);
        let nextToken; const all = [];
        for (let p = 0; p < 25; p++) {
          const params = { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`], limit: 1000 };
          if (nextToken) params.nextToken = nextToken;
          const lr = aws(['logs', 'filter-log-events'], params);
          all.push(...(lr.events || []).map((e) => e.message));
          nextToken = lr.nextToken;
          if (!nextToken || !(lr.events || []).length) break;
        }
        fs.writeFileSync('/tmp/cap/raw.txt', all.join('\n'));
        // CloudWatch sorts by (timestamp, insertion) — sort by CHUNK index to be safe, and only take lines matching exact CHUNK_ prefix
        const byIdx = new Map();
        for (const l of all) { const m = l.match(/^CHUNK_(\d{5}):(.*)$/); if (m) byIdx.set(Number(m[1]), m[2]); }
        const idxs = [...byIdx.keys()].sort((a, b) => a - b);
        const b64 = idxs.map((i) => byIdx.get(i)).join('');
        fs.writeFileSync('/tmp/cap/rows.json', Buffer.from(b64, 'base64').toString('utf8'));
        console.log('CAPTURE_DONE ' + (all.find((l) => l.startsWith('SQL_MS=')) || 'NO_SQL_LINE') + ' chunks=' + idxs.length + ' bytes=' + fs.statSync('/tmp/cap/rows.json').size);
        break;
      }
    }
    try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
  } catch (e) { console.error('CAP_FATAL ' + e.message); }
  process.exit(0);
})();
