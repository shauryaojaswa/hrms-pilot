const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/detach2'; fs.mkdirSync(W, { recursive: true });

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
    // 1. Stop any still-running old unscoped detach tasks immediately.
    const stopped = [];
    for (const status of ['RUNNING', 'PENDING']) {
      let nt;
      do {
        const p = { cluster: 'hrms-prod-cluster', desiredStatus: status, maxResults: 100 };
        if (nt) p.nextToken = nt;
        const l = aws(['ecs', 'list-tasks'], p);
        nt = l.nextToken;
        if (l.taskArns && l.taskArns.length) {
          const d = aws(['ecs', 'describe-tasks'], { cluster: 'hrms-prod-cluster', tasks: l.taskArns });
          for (const t of (d.tasks || [])) {
            if (t.startedBy === 'qa-detach-access' && t.lastStatus !== 'STOPPED') {
              try { aws(['ecs', 'stop-task'], { cluster: 'hrms-prod-cluster', task: t.taskArn, reason: 'superseded by scoped detach' }); stopped.push(t.taskArn); } catch {}
            }
          }
        }
      } while (nt);
    }
    console.log('STOPPED_OLD_TASKS=' + stopped.length);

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

    // Old test companies ONLY: created before 2026-12-29 14:00 UTC AND matching exact known test patterns.
    // Any other company owned by this operator (especially newly created live ones) is bound/restored via app_operator_bind_tenant.
    const script = [
      "(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:60000});await c.connect();",
      "await c.query('BEGIN');",
      "const po=await c.query(`SELECT id FROM platform_operators WHERE email='amit@hrlance.in' AND status='ACTIVE' ORDER BY created_at LIMIT 1`);",
      "let opId=po.rows[0]?.id;",
      "if(!opId){const u=await c.query(`SELECT DISTINCT operator_id FROM users WHERE tenant_id='23c26d68-635a-4369-b45d-ed51daee5371' AND operator_id IS NOT NULL`);if(u.rows.length)opId=u.rows[0].operator_id;}",
      "if(!opId) throw new Error('operator not found');",
      "const isOld=`(t.created_at < timestamptz '2026-12-29 14:00:00+00') AND (t.name='Pragati Industrial Services' OR t.name IN ('Demo Company','hone') OR t.name LIKE 'QA Autonomous Sandbox%' OR t.name LIKE '%(Demo)')`;",
      "const before=await c.query(`SELECT t.id,t.name,t.created_at FROM operator_tenant_access a JOIN tenants t ON t.id=a.tenant_id WHERE a.operator_id=$1 ORDER BY t.created_at`,[opId]);",
      "const oldT=await c.query(`SELECT t.id,t.name FROM tenants t WHERE ${isOld} ORDER BY t.created_at`);",
      "const del=await c.query(`DELETE FROM operator_tenant_access a USING tenants t WHERE a.tenant_id=t.id AND a.operator_id=$1 AND ${isOld}`,[opId]);",
      // Restore / keep binding for every non-old-test tenant this operator has a user row in (covers new live companies created at any time).
      "const keep=await c.query(`SELECT t.id,t.name FROM tenants t JOIN users u ON u.tenant_id=t.id AND u.operator_id=$1 WHERE NOT (${isOld}) GROUP BY t.id,t.name ORDER BY t.created_at`,[opId]);",
      "for(const k of keep.rows){await c.query(`SELECT app_operator_bind_tenant($1,$2,COALESCE((SELECT m.roles FROM memberships m JOIN users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id WHERE u.tenant_id=$2 AND u.operator_id=$1 LIMIT 1), '{}'::text[]), NULL)`,[opId,k.id]);}",
      "const newest=keep.rows.length?keep.rows[keep.rows.length-1].id:null;",
      "await c.query(`UPDATE platform_operators SET last_tenant_id=$2 WHERE id=$1`,[opId,newest]);",
      "const after=await c.query(`SELECT t.id,t.name FROM operator_tenant_access a JOIN tenants t ON t.id=a.tenant_id WHERE a.operator_id=$1 ORDER BY t.created_at`,[opId]);",
      "await c.query('COMMIT');",
      "console.log('SCOPED_DETACH_RESULT '+JSON.stringify({stoppedOldTasks:"+JSON.stringify(stopped.length)+",operatorId:opId,before:before.rows.map(r=>r.name),removedOldTest:oldT.rows.map(r=>r.name),deletedAccessRows:del.rowCount,keptOrRestoredNonTest:keep.rows.map(r=>r.name),after:after.rows.map(r=>r.name),landLastTenantName:newest?keep.rows[keep.rows.length-1].name:null}));",
      "await c.end();})().catch(e=>{console.error('SCOPED_DETACH_ERR '+e.message);process.exit(1);})",
    ].join('');

    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: regArn, count: 1, startedBy: 'qa-scoped-detach', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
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
        const line = msgs.find((m) => m.includes('SCOPED_DETACH_RESULT '));
        const errs = msgs.filter((m) => m.includes('SCOPED_DETACH_ERR')).slice(0, 2);
        const out = { taskExitCode: exitCode, result: line ? JSON.parse(line.slice(line.indexOf('SCOPED_DETACH_RESULT ') + 21)) : null, errors: errs };
        fs.writeFileSync(W + '/out.json', JSON.stringify(out, null, 2));
        console.log('SCOPED_DETACH_DONE ' + JSON.stringify(out));
        break;
      }
    }
  } catch (e) {
    fs.writeFileSync(W + '/out.json', JSON.stringify({ fatal: String(e.message).slice(0, 500) }, null, 2));
    console.error('SCOPED_DETACH_FATAL ' + e.message);
  } finally {
    if (regArn) { try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {} }
  }
  process.exit(0);
})();
