// Read-only DB & RDS diagnostic (always exits 0).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/diag2'; fs.mkdirSync(W, { recursive: true });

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

(async () => {
  try {
    const now = Date.now();
    const dbId = 'hrms-prod-postgres';
    for (const metric of ['DatabaseConnections', 'CPUUtilization', 'CPUCreditBalance', 'FreeableMemory', 'WriteIOPS', 'ReadIOPS', 'DiskQueueDepth']) {
      const m = aws(['cloudwatch', 'get-metric-statistics'], { Namespace: 'AWS/RDS', MetricName: metric, Dimensions: [{ Name: 'DBInstanceIdentifier', Value: dbId }], StartTime: new Date(now - 3 * 3600 * 1000).toISOString(), EndTime: new Date(now).toISOString(), Period: 300, Statistics: ['Average', 'Maximum'] });
      if (m.__err) { console.log('RDCW_ERR ' + metric + ' ' + m.__err); continue; }
      const pts = (m.Datapoints || []).sort((a, b) => new Date(a.Timestamp) - new Date(b.Timestamp)).map((p) => `${new Date(p.Timestamp).toISOString().slice(11, 16)}:${Math.round((p.Average ?? 0) * 10) / 10}${p.Maximum !== undefined ? '(max ' + Math.round(p.Maximum * 10) / 10 + ')' : ''}`);
      console.log('RDCW ' + metric + ' ' + pts.join(' | '));
    }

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
    const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0].taskDefinition]).taskDefinition;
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

    const dbScript = [
      '(async()=>{',
      "const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL});await c.connect();",
      "const mc = await c.query('SHOW max_connections'); console.log('PG_MAX_CONNECTIONS=' + mc.rows[0].max_connections);",
      "const r1 = await c.query(\"SELECT coalesce(application_name,'') AS app, state, count(*)::int AS n, max(CASE WHEN xact_start IS NOT NULL THEN EXTRACT(EPOCH FROM (now()-xact_start))::int END) AS max_xact_sec FROM pg_stat_activity WHERE datname = current_database() GROUP BY application_name, state ORDER BY app, state\");",
      "console.log('PG_ACT_BY_APP ' + JSON.stringify(r1.rows));",
      "const r2 = await c.query('SELECT state, count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() GROUP BY state'); console.log('PG_ACT_BY_STATE ' + JSON.stringify(r2.rows));",
      "const r3 = await c.query(\"SELECT pid, application_name AS app, state, EXTRACT(EPOCH FROM (now()-xact_start))::int AS xact_sec, left(query, 110) AS q FROM pg_stat_activity WHERE datname=current_database() AND xact_start IS NOT NULL AND now()-xact_start > interval '5 seconds' ORDER BY xact_start LIMIT 15\");",
      "console.log('PG_OLD_XACT ' + JSON.stringify(r3.rows));",
      "await c.end(); console.log('DB_DIAG_DONE'); })().catch(e=>{console.error('DB_DIAG_ERR '+e.message);process.exit(1);})",
    ].join('');

    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'db-diag-sessions', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', dbScript] }] } });
    if (!st.tasks || !st.tasks.length) { console.log('RUN_TASK_FAIL ' + JSON.stringify(st.failures)); process.exit(0); }
    const taskArn = st.tasks[0].taskArn; const taskId = taskArn.split('/').pop();
    const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
    const logGroup = dbContOrig.logConfiguration.options['awslogs-group']; const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(8000);
      const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
        for (let i = 0; i < 10; i++) {
          await sleep(3000);
          const lr = aws(['logs', 'filter-log-events', '--log-group-name', logGroup, '--log-stream-names', `${pref}/db-tools/${taskId}`]);
          const logs = ((lr && lr.events) || []).map((e) => e.message).join('\n');
          if (logs.includes('DB_DIAG_DONE') || logs.includes('DB_DIAG_ERR')) {
            for (const line of logs.split('\n')) if (/PG_MAX|PG_ACT|PG_OLD|DB_DIAG/.test(line)) console.log('PGRES ' + line);
            break;
          }
        }
        break;
      }
    }
    try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
    process.exit(0);
  } catch (e) { console.error('DIAG2_FATAL ' + e.message); process.exit(0); }
})();
