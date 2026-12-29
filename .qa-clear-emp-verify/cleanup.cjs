// Scoped cleanup of ONLY the exact temp verification tenant_id from operator_tenant_access.
// Also captures live ECS task-definition image tags for api, worker and web as runner evidence.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/clv/cleanup'; fs.mkdirSync(W, { recursive: true });
const OUT = process.env.QA_OUT_DIR || '.qa-clear-emp-verify/out';
fs.mkdirSync(OUT, { recursive: true });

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
  const result = { tempTenantId: null, remainingAccessForTempTenant: null };
  try {
    const ecsOut = { cluster: 'hrms-prod-cluster', services: {} };
    const svcNames = ['api', 'worker', 'web'];
    const svcs = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', ...svcNames]).services || [];
    for (const s of svcs) {
      const td = aws(['ecs', 'describe-task-definition', '--task-definition', s.taskDefinition]).taskDefinition;
      const imgs = (td.containerDefinitions || []).map((c) => ({ name: c.name, image: c.image, tag: c.image.includes(':') ? c.image.slice(c.image.lastIndexOf(':') + 1) : null }));
      ecsOut.services[s.serviceName] = { taskDefinition: s.taskDefinition, desiredCount: s.desiredCount, runningCount: s.runningCount, images: imgs };
    }
    fs.writeFileSync(OUT + '/ecs-images.json', JSON.stringify(ecsOut, null, 2));
    console.log('ECS_LIVE_IMAGES ' + JSON.stringify(ecsOut));
  } catch (e) {
    console.log('ECS_IMAGES_ERR ' + e.message);
  }

  try {
    const tidFile = '.qa-clear-emp-verify/work/temp-tenant-id.txt';
    let tid = fs.existsSync(tidFile) ? fs.readFileSync(tidFile, 'utf8').trim() : '';
    result.tempTenantId = tid || null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tid)) {
      console.log('CLEANUP_SKIP_NO_VALID_TEMP_ID');
      fs.writeFileSync(OUT + '/cleanup-result.json', JSON.stringify(result, null, 2));
      process.exit(0);
    }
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

      const script = `(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:30000});await c.connect();const beforeOther=(await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id<>$1",['${tid}'])).rows[0].n;const d=await c.query("DELETE FROM operator_tenant_access WHERE tenant_id=$1",['${tid}']);await c.query("UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id=$1",['${tid}']);const r=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${tid}']);const afterOther=(await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id<>$1",['${tid}'])).rows[0].n;console.log('TMP_CLEANUP_JSON '+JSON.stringify({tenantId:'${tid}',deletedAccessRows:d.rowCount,remainingAccessForTempTenant:r.rows[0].n,otherAccessRowsBefore:beforeOther,otherAccessRowsAfter:afterOther}));await c.end();})().catch(e=>{console.error('TMP_CLEANUP_ERR '+e.message);process.exit(1);})`;

      const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: regArn, count: 1, startedBy: 'qa-tmp-tid-cleanup', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] } });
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
          const line = (lr.events || []).map((e) => e.message).find((m) => m.includes('TMP_CLEANUP_JSON '));
          console.log('TMP_CLEANUP_DONE ' + (line || 'NO_JSON'));
          if (line) {
            try { Object.assign(result, JSON.parse(line.slice(line.indexOf('TMP_CLEANUP_JSON ') + 17))); } catch {}
          }
          break;
        }
      }
    } catch (e) { console.error('TMP_CLEANUP_FATAL ' + e.message); result.cleanupError = String(e.message); }
    finally { if (regArn) { try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {} } }
  } catch (e) { console.error('CLEANUP_OUTER_ERR ' + e.message); }
  fs.writeFileSync(OUT + '/cleanup-result.json', JSON.stringify(result, null, 2));
  process.exit(0);
})();
