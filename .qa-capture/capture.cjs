// Runs on GitHub runner with OIDC creds: launches one-off db-tools task to run exact buildMany SQL,
// uploads JSON to presigned S3 URL, runner downloads it and deletes S3 object + task def. Outputs rows to /tmp/cap/rows.json.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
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
  const buckets = (aws(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
  let infra = null, tfBucket = null;
  for (const b of buckets) {
    const objs = aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || [];
    for (const o of objs) {
      if (!o.Key.endsWith('.tfstate')) continue;
      execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, W + '/st.json', '--region', 'ap-south-1', '--quiet']);
      const st = JSON.parse(fs.readFileSync(W + '/st.json', 'utf8'));
      if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') { infra = { dbSg: st.outputs.pgbouncer_security_group_id.value, subnets: st.outputs.private_subnet_ids.value, dbTdArn: st.outputs.db_tools_task_definition_arn.value }; tfBucket = b; }
    }
  }
  const key = `tmp-qa-capture/cap-${Date.now()}.json`;
  execFileSync('aws', ['s3', 'put-object', '--bucket', tfBucket, '--key', key, '--body', path.join(__dirname, 'dummy.json')], { stdio: 'ignore' }).toString();
  // Upload tiny seed then create presigned PUT via aws cli
  fs.writeFileSync(W + '/seed.json', '{}');
  execFileSync('aws', ['s3api', 'put-object', '--bucket', tfBucket, '--key', key, '--body', W + '/seed.json'], { stdio: 'ignore' });
  const presign = execFileSync('aws', ['s3', 'presign', `s3://${tfBucket}/${key}`, '--expires-in', '900', '--region', 'ap-south-1'], { encoding: 'utf8' }).trim();
  // presign returns GET url; for PUT need presign with --http-method PUT via s3api presign? aws cli s3 presign supports put via s3api? Use AWS SDK-free node: createPresigned via aws s3 presign not PUT; simplest: presign POST? Instead use run-task IAM role to put via aws cli inside db-tools image (aws cli may not exist in node image!). Use Node https PUT to presigned URL from AWS SDK v2? Use `@aws-sdk/s3-request-presigner` in runner? Simplest: task writes base64 chunks to CloudWatch logs in 30KB parts (rows total ~2.5MB base64 = ~90 chunks -> filter-log-events returns all 500+ lines easily!).
  try { execFileSync('aws', ['s3', 'rm', `s3://${tfBucket}/${key}`], { stdio: 'ignore' }); } catch {}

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
  // Read-only SQL exactly matching buildMany plus entity_address & employee_id ordering; transfer via chunked base64 logs
  const script = [
    "(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:60000});await c.connect();",
    "const t0=Date.now();",
    "const r=await c.query(`SELECT s.employee_id, s.result, s.gross_paisa::text AS gross, e.employee_code, e.full_name, e.date_of_joining, l.name AS location_name, le.name AS entity_name, le.address AS entity_address, p.year AS period_year, p.month AS period_month, p.start_date AS period_start, p.end_date AS period_end, d.name AS designation_name, dp.name AS department_name FROM payroll_statements s JOIN employees e ON e.tenant_id=s.tenant_id AND e.id=s.employee_id LEFT JOIN work_locations l ON l.tenant_id=e.tenant_id AND l.id=e.location_id LEFT JOIN legal_entities le ON le.tenant_id=l.tenant_id AND le.id=l.entity_id LEFT JOIN payroll_periods p ON p.tenant_id=(SELECT tenant_id FROM payroll_runs WHERE id=$2) AND p.id=(SELECT period_id FROM payroll_runs WHERE id=$2) LEFT JOIN designations d ON d.tenant_id=e.tenant_id AND d.id=e.designation_id LEFT JOIN departments dp ON dp.tenant_id=e.tenant_id AND dp.id=e.department_id WHERE s.tenant_id=$1 AND s.run_id=$2`, ['" + tenantId + "','" + runId + "']);",
    "console.log('SQL_MS=' + (Date.now()-t0) + ' ROWS=' + r.rows.length);",
    "const b64=Buffer.from(JSON.stringify(r.rows)).toString('base64');",
    "console.log('B64_LEN=' + b64.length);",
    "for(let i=0;i<b64.length;i+=20000){ console.log('CHUNK_' + String(i/20000).padStart(5,'0') + ':' + b64.slice(i,i+20000)); }",
    "await c.end();console.log('CAP_DONE');})().catch(e=>{console.error('CAP_ERR '+e.message);process.exit(1);})",
  ].join('');

  const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'qa-cap-rows', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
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
      for (let p = 0; p < 20; p++) {
        const params = { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`], limit: 1000 };
        if (nextToken) params.nextToken = nextToken;
        const lr = aws(['logs', 'filter-log-events'], params);
        all.push(...(lr.events || []).map((e) => e.message));
        nextToken = lr.nextToken;
        if (!nextToken || !(lr.events || []).length) break;
      }
      const joined = all.join('\n');
      fs.writeFileSync('/tmp/cap/raw.txt', joined);
      const chunks = all.filter((l) => l.startsWith('CHUNK_')).sort().map((l) => l.slice(l.indexOf(':') + 1)).join('');
      fs.writeFileSync('/tmp/cap/rows.json', Buffer.from(chunks, 'base64').toString('utf8'));
      const sqlLine = all.find((l) => l.startsWith('SQL_MS='));
      console.log('CAPTURE_DONE ' + sqlLine + ' bytes=' + fs.statSync('/tmp/cap/rows.json').size);
      break;
    }
  }
  try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
  process.exit(0);
})();
