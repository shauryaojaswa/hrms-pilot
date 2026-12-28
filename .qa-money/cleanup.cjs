// Always-run cleanup sweep for the money-oracle suite. Idempotent; safe if state.json is absent.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const OUT = process.env.QA_OUT_DIR || path.join(__dirname, 'out');
const WORK = process.env.QA_WORKDIR || path.join(__dirname, 'work');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
const stateFile = path.join(OUT, 'state.json');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const out = { tenantPurged: false, operatorRemoved: false, cognitoDeleted: false, notes: [] };

function awsJson(args, obj) {
  const regionArgs = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj !== undefined) {
    const f = path.join(WORK, `cl-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`);
    fs.writeFileSync(f, JSON.stringify(obj), { mode: 0o600 });
    try { const o = execFileSync('aws', [...regionArgs, '--cli-input-json', `file://${f}`], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 }); return o.trim() ? JSON.parse(o) : null; }
    finally { try { fs.unlinkSync(f); } catch {} }
  }
  const o = execFileSync('aws', regionArgs, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  return o.trim() ? JSON.parse(o) : null;
}

(async () => {
  // 1. DB cleanup if tenant or approver sub was recorded
  if (state.tenantId || state.approverSub) {
    try {
      const buckets = (awsJson(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
      let infra = null;
      for (const b of buckets) {
        for (const o of (awsJson(['s3api', 'list-objects-v2', '--bucket', b]).Contents || [])) {
          if (!o.Key.endsWith('.tfstate')) continue;
          try {
            execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, path.join(WORK, 'cl-st.json'), '--region', 'ap-south-1', '--quiet']);
            const st = JSON.parse(fs.readFileSync(path.join(WORK, 'cl-st.json'), 'utf8'));
            if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') {
              infra = { dbSg: st.outputs.pgbouncer_security_group_id?.value, subnets: st.outputs.private_subnet_ids?.value, dbTdArn: st.outputs.db_tools_task_definition_arn?.value };
            }
          } catch {}
        }
      }
      if (!infra) throw new Error('infra outputs not found');
      const apiSvc = awsJson(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
      const apiTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
      const apiImg = apiTd.containerDefinitions.find((c) => c.name === 'api').image;
      const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
      const dbTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
      const cont = structuredClone(dbTd.containerDefinitions.find((c) => c.name === 'db-tools'));
      cont.image = apiImg;
      for (const s of (apiCont.secrets || [])) if (s.name === 'DIRECT_DATABASE_URL' && !(cont.secrets || []).some((x) => x.name === s.name)) cont.secrets = [...(cont.secrets || []), s];
      for (const e of (apiCont.environment || [])) if (e.name === 'DIRECT_DATABASE_URL' && !(cont.environment || []).some((x) => x.name === e.name)) cont.environment = [...(cont.environment || []), e];
      const allowed = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
      const td = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
      for (const k of allowed) if (dbTd[k] != null) td[k] = dbTd[k];
      const reg = awsJson(['ecs', 'register-task-definition'], td);
      const code = `(async()=>{
        const pg=require('pg'); const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL}); await c.connect();
        const tid=process.env.TID||''; const sub=process.env.SUB||'';
        if (tid) { const t=await c.query('SELECT id,name FROM tenants WHERE id=$1',[tid]); if (t.rows.length) { if(!String(t.rows[0].name).startsWith('QA Money Oracle ')) throw new Error('bad tenant name'); await c.query('UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id=$1',[tid]); await c.query('SELECT purge_tenant($1::uuid,true)',[tid]); } }
        if (sub) { await c.query('DELETE FROM operator_tenant_access WHERE operator_id IN (SELECT id FROM platform_operators WHERE cognito_sub=$1)',[sub]); await c.query("DELETE FROM platform_operators WHERE cognito_sub=$1 AND display_name='QA Money Oracle Approver (Temporary)'",[sub]); }
        const leftT = await c.query("SELECT count(*)::int AS n FROM tenants WHERE (id = nullif($1,'')::uuid) OR name LIKE 'QA Money Oracle %'",[tid]);
        const leftO = await c.query("SELECT count(*)::int AS n FROM platform_operators WHERE cognito_sub = nullif($1,'') OR display_name='QA Money Oracle Approver (Temporary)'",[sub]);
        console.log('SWEEP_TENANTS_LEFT='+leftT.rows[0].n); console.log('SWEEP_OPERATORS_LEFT='+leftO.rows[0].n); await c.end();
      })().catch(e=>{console.error('SWEEP_ERR '+e.message); process.exit(1);})`;
      try {
        const st = awsJson(['ecs', 'run-task'], {
          cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'qa-money-sweep',
          networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } },
          overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', code], environment: [{ name: 'TID', value: state.tenantId || '' }, { name: 'SUB', value: state.approverSub || '' }] }] },
        });
        const taskArn = st.tasks[0].taskArn; const taskId = taskArn.split('/').pop();
        const dbCont = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
        const logGroup = dbCont?.logConfiguration?.options?.['awslogs-group']; const prefix = dbCont?.logConfiguration?.options?.['awslogs-stream-prefix'] || 'db-tools';
        const deadline = Date.now() + 6 * 60 * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 8000));
          const d = awsJson(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]).tasks[0];
          if (d.lastStatus === 'STOPPED') {
            const ec = (d.containers || []).find((x) => x.name === 'db-tools')?.exitCode;
            out.dbExitCode = ec;
            try {
              const lr = awsJson(['logs', 'filter-log-events', '--log-group-name', logGroup, '--log-stream-names', `${prefix}/db-tools/${taskId}`]);
              out.dbLogs = (lr.events || []).map((e) => e.message).join('\n').slice(-1200);
            } catch {}
            break;
          }
        }
      } finally {
        try { awsJson(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
      }
      const logs = out.dbLogs || '';
      out.tenantPurged = logs.includes('SWEEP_TENANTS_LEFT=0');
      out.operatorRemoved = logs.includes('SWEEP_OPERATORS_LEFT=0');
    } catch (e) { out.dbError = String(e.message).slice(0, 200); }
  } else { out.notes.push('no state file — nothing DB to sweep'); }

  // 2. Cognito user cleanup
  if (state.poolId && state.approverEmail) {
    try {
      awsJson(['cognito-idp', 'admin-delete-user'], { UserPoolId: state.poolId, Username: state.approverEmail });
    } catch {}
    try { awsJson(['cognito-idp', 'admin-get-user'], { UserPoolId: state.poolId, Username: state.approverEmail }); out.cognitoDeleted = false; }
    catch { out.cognitoDeleted = true; }
  } else { out.notes.push('no cognito details to sweep'); }

  fs.writeFileSync(path.join(OUT, 'cleanup.json'), JSON.stringify(out, null, 2));
  console.log('SWEEP_RESULT ' + JSON.stringify(out));
  process.exit(0);
})();
