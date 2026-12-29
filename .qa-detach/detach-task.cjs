// Runs on GitHub runner with OIDC creds. Detaches all tenants from amit's operator access
// (operator_tenant_access rows ONLY — zero employee/payroll/audit deletion), saves JSON result.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/detach'; fs.mkdirSync(W, { recursive: true });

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
  let regArn = null;
  try {
    const buckets = (aws(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
    let infra = null;
    for (const b of buckets) {
      for (const o of (aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || [])) {
        if (!o.Key.endsWith('.tfstate')) continue;
        execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, W + '/st.json', '--region', 'ap-south-1', '--quiet'], { stdio: 'ignore' });
        const st = JSON.parse(fs.readFileSync(W + '/st.json', 'utf8'));
        if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') {
          infra = { dbSg: st.outputs.pgbouncer_security_group_id.value, subnets: st.outputs.private_subnet_ids.value, dbTdArn: st.outputs.db_tools_task_definition_arn.value };
        }
      }
    }
    if (!infra) throw new Error('infra outputs not found');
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

    const script = [
      "(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:60000});await c.connect();",
      "await c.query('BEGIN');",
      "const pr=await c.query(`SELECT DISTINCT operator_id FROM operator_tenant_access WHERE tenant_id='23c26d68-635a-4369-b45d-ed51daee5371'`);",
      "if(pr.rows.length!==1) throw new Error('expected 1 operator for Pragati, got '+pr.rows.length);",
      "const opId=pr.rows[0].operator_id;",
      "const before=await c.query(`SELECT t.id, t.name, t.status FROM operator_tenant_access a JOIN tenants t ON t.id=a.tenant_id WHERE a.operator_id=$1 ORDER BY t.created_at`,[opId]);",
      "const del=await c.query(`DELETE FROM operator_tenant_access WHERE operator_id=$1`,[opId]);",
      "await c.query(`UPDATE platform_operators SET last_tenant_id=NULL WHERE id=$1`,[opId]);",
      "const after=await c.query(`SELECT t.id, t.name FROM operator_tenant_access a JOIN tenants t ON t.id=a.tenant_id WHERE a.operator_id=$1`,[opId]);",
      "const tenantsStillInDb=await c.query(`SELECT count(*)::int AS n FROM tenants`);",
      "await c.query('COMMIT');",
      "console.log('DETACH_RESULT '+JSON.stringify({operatorId:opId,before:before.rows,deletedAccessRows:del.rowCount,after:after.rows,tenantRowsStillPreservedInDb:tenantsStillInDb.rows[0].n}));",
      "await c.end();})().catch(e=>{console.error('DETACH_ERR '+e.message);process.exit(1);})",
    ].join('');

    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: regArn, count: 1, startedBy: 'qa-detach-access', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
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
        const exitCode = d.tasks[0].containers?.find((x) => x.name === 'db-tools')?.exitCode;
        const lr = aws(['logs', 'filter-log-events'], { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`], limit: 200 });
        const msgs = (lr.events || []).map((e) => e.message);
        const line = msgs.find((m) => m.includes('DETACH_RESULT '));
        const errLine = msgs.filter((m) => m.includes('DETACH_ERR')).slice(0, 2);
        const out = { taskExitCode: exitCode, result: line ? JSON.parse(line.slice(line.indexOf('DETACH_RESULT ') + 14)) : null, errors: errLine };
        fs.writeFileSync(W + '/out.json', JSON.stringify(out, null, 2));
        console.log('DETACH_DONE ' + JSON.stringify(out));
        break;
      }
    }
  } catch (e) {
    fs.writeFileSync(W + '/out.json', JSON.stringify({ fatal: String(e.message).slice(0, 500) }, null, 2));
    console.error('DETACH_FATAL ' + e.message);
  } finally {
    if (regArn) { try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {} }
  }
  process.exit(0);
})();
