// Cleans switcher access for temp A (already removed by close) and temp B (only exact UUIDs),
// clears last_tenant_id if pointing to A or B, and reports closed status + preserved DB rows.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/bdv/cleanup'; fs.mkdirSync(W, { recursive: true });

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
  const outDir = process.env.QA_OUT_DIR || '.qa-cdel/out';
  const lines = fs.existsSync(outDir + '/temp-ids.txt') ? fs.readFileSync(outDir + '/temp-ids.txt', 'utf8').trim().split(/\s+/) : [];
  const [idB, idA] = lines;
  const valid = (x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x || '');
  if (!valid(idA) || !valid(idB)) { console.log('CLEANUP_SKIP_NO_IDS'); process.exit(0); }
  let regArn = null;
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
    regArn = reg.taskDefinition.taskDefinitionArn;

    const script = `(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:30000});await c.connect();const tA=await c.query("SELECT status FROM tenants WHERE id=$1",['${idA}']);const aLinks=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${idA}']);await c.query("DELETE FROM operator_tenant_access WHERE tenant_id IN ($1,$2)",['${idA}','${idB}']);await c.query("UPDATE tenants SET status='CLOSED', updated_at=now() WHERE id IN ($1,$2) AND status <> 'CLOSED'",['${idA}','${idB}']);await c.query("UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id IN ($1,$2)",['${idA}','${idB}']);const remB=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${idB}']);const remA=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${idA}']);const tB2=await c.query("SELECT status FROM tenants WHERE id=$1",['${idB}']);const empsKept=await c.query("SELECT count(*)::int AS n FROM employees WHERE tenant_id=$1",['${idA}']);console.log('BD_CLEANUP_JSON '+JSON.stringify({tempAStatus:tA.rows[0]?.status,tempBStatus:tB2.rows[0]?.status,tempAAccessRowsBefore:aLinks.rows[0].n,tempARemainingAccess:remA.rows[0].n,tempBRemainingAccess:remB.rows[0].n,tempAEmployeesPreservedInDb:empsKept.rows[0].n}));await c.end();})().catch(e=>{console.error('BD_CLEANUP_ERR '+e.message);process.exit(1);})`;

    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: regArn, count: 1, startedBy: 'qa-bdel-cleanup', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
    const taskArn = st.tasks[0].taskArn; const taskId = taskArn.split('/').pop();
    const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
    const lg = dbContOrig.logConfiguration.options['awslogs-group']; const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
    const deadline = Date.now() + 3 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(7000);
      const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
        await sleep(5000);
        const lr = aws(['logs', 'filter-log-events'], { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`], limit: 100 });
        const line = (lr.events || []).map((e) => e.message).find((m) => m.includes('BD_CLEANUP_JSON '));
        if (line) fs.writeFileSync(outDir + '/cleanup.json', line.slice(line.indexOf('BD_CLEANUP_JSON ') + 17));
        console.log('BD_CLEANUP_DONE ' + (line || 'NO_JSON'));
        break;
      }
    }
  } catch (e) { console.error('BD_CLEANUP_FATAL ' + e.message); }
  finally { if (regArn) { try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {} } }
  process.exit(0);
})();
