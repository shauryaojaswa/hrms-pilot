// Always-run sweep: ensures no temporary QA company (name prefix QA NegNet Temp AutoPurge) remains.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const outDir = process.env.QA_OUT_DIR;
const workDir = process.env.QA_WORKDIR || '/tmp';
const tf = outDir + '/temp-tenant.txt';
const tid = fs.existsSync(tf) ? fs.readFileSync(tf, 'utf8').trim() : '';
const awsJson = (args, obj) => {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj) {
    fs.writeFileSync(workDir + '/sweep-in.json', JSON.stringify(obj));
    return JSON.parse(execFileSync('aws', [...a, '--cli-input-json', 'file://' + workDir + '/sweep-in.json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  }
  return JSON.parse(execFileSync('aws', a, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
};
if (tid && !/^[0-9a-f-]{36}$/i.test(tid)) throw new Error('unexpected temp-tenant.txt content');

const buckets = (awsJson(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
let infra = null;
for (const b of buckets) {
  for (const o of (awsJson(['s3api', 'list-objects-v2', '--bucket', b]).Contents || [])) {
    if (!o.Key.endsWith('.tfstate')) continue;
    try {
      execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, workDir + '/sweep-st.json', '--region', 'ap-south-1', '--quiet']);
      const st = JSON.parse(fs.readFileSync(workDir + '/sweep-st.json', 'utf8'));
      if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') {
        infra = {
          dbSg: st.outputs.pgbouncer_security_group_id?.value,
          subnets: st.outputs.private_subnet_ids?.value,
          dbTdArn: st.outputs.db_tools_task_definition_arn?.value,
        };
      }
    } catch {}
  }
}
if (!infra) throw new Error('infra outputs not found');

const apiTd = awsJson(['ecs', 'describe-task-definition', '--task-definition', awsJson(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0].taskDefinition]).taskDefinition;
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

const code = `(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL});await c.connect();const t=process.env.TARGET_TID;if(t){const r=await c.query('SELECT name FROM tenants WHERE id=$1',[t]);if(r.rows.length){if(!String(r.rows[0].name).startsWith('QA NegNet Temp AutoPurge '))throw new Error('bad name');await c.query('UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id=$1',[t]);await c.query('SELECT purge_tenant($1::uuid,true)',[t]);}}const left=await c.query("SELECT count(*)::int AS n FROM tenants WHERE name LIKE 'QA NegNet Temp AutoPurge %'");console.log('SWEEP_REMAINING_AUTOPURGE_ROWS=' + left.rows[0].n);await c.end();})().catch(e=>{console.error('SWEEP_ERR '+e.message);process.exit(1);})`;

(async () => {
  try {
    const st = awsJson(['ecs', 'run-task'], {
      cluster: 'hrms-prod-cluster', launchType: 'FARGATE',
      taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'qa-sweep',
      networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } },
      overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', code], environment: [{ name: 'TARGET_TID', value: tid || '' }] }] },
    });
    const taskArn = st.tasks[0].taskArn;
    const deadline = Date.now() + 6 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 8000));
      const d = awsJson(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]).tasks[0];
      if (d.lastStatus === 'STOPPED') {
        const ec = (d.containers || []).find((x) => x.name === 'db-tools')?.exitCode;
        console.log('SWEEP_TASK_STOPPED_EXIT=' + ec);
        if (ec !== 0) process.exitCode = 1;
        break;
      }
    }
  } finally {
    try { awsJson(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
  }
})();
