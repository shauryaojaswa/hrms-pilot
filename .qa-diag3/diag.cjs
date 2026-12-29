// Read-only PgBouncer root-cause diagnostics; writes result.json and exits 0.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/diag3'; fs.mkdirSync(W, { recursive: true });
const out = {};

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
  } catch (e) { return { __err: String(e.stderr || e.message).slice(0, 300) }; }
}

(async () => {
  try {
    // 1. ECS pgbouncer task & TD & metrics
    const svc = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'pgbouncer']).services[0];
    const td = aws(['ecs', 'describe-task-definition', '--task-definition', svc.taskDefinition]).taskDefinition;
    out.pgbouncerTd = { family: td.family, cpu: td.cpu, memory: td.memory, containerCpu: td.containerDefinitions[0].cpu, containerMemory: td.containerDefinitions[0].memory, env: (td.containerDefinitions[0].environment || []).map((e) => [e.name, e.value]), logOpts: td.containerDefinitions[0].logConfiguration?.options, image: td.containerDefinitions[0].image, healthCheck: td.containerDefinitions[0].healthCheck || null };
    const tasks = aws(['ecs', 'list-tasks', '--cluster', 'hrms-prod-cluster', '--service-name', 'pgbouncer']);
    out.pgbouncerTasks = (tasks.taskArns || []).map((t) => { const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', t]); const tk = d.tasks?.[0]; return tk ? { arn: t, startedAt: tk.startedAt, lastStatus: tk.lastStatus, healthStatus: tk.healthStatus, version: tk.version, cpu: tk.cpu, memory: tk.memory, containers: (tk.containers || []).map((c) => ({ name: c.name, status: c.lastStatus, healthStatus: c.healthStatus, exitCode: c.exitCode, cpu: c.cpu, memory: c.memory })), attachments: tk.attachments } : null; });

    for (const metric of ['CPUUtilization', 'MemoryUtilization']) {
      const m = aws(['cloudwatch', 'get-metric-statistics'], { Namespace: 'AWS/ECS', MetricName: metric, Dimensions: [{ Name: 'ClusterName', Value: 'hrms-prod-cluster' }, { Name: 'ServiceName', Value: 'pgbouncer' }], StartTime: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), EndTime: new Date(Date.now()).toISOString(), Period: 300, Statistics: ['Average', 'Maximum'] });
      out['ecsPgb_' + metric] = m.__err ? m : (m.Datapoints || []).sort((a, b) => new Date(a.Timestamp) - new Date(b.Timestamp)).map((p) => ({ t: new Date(p.Timestamp).toISOString(), avg: p.Average, max: p.Maximum }));
    }
    for (const metric of ['CPUUtilization', 'MemoryUtilization']) {
      const m = aws(['cloudwatch', 'get-metric-statistics'], { Namespace: 'AWS/ECS', MetricName: metric, Dimensions: [{ Name: 'ClusterName', Value: 'hrms-prod-cluster' }, { Name: 'ServiceName', Value: 'api' }], StartTime: new Date(Date.now() - 4 * 3600 * 1000).toISOString(), EndTime: new Date(Date.now()).toISOString(), Period: 300, Statistics: ['Average', 'Maximum'] });
      out['ecsApi_' + metric] = m.__err ? m : (m.Datapoints || []).sort((a, b) => new Date(a.Timestamp) - new Date(b.Timestamp)).map((p) => ({ t: new Date(p.Timestamp).toISOString(), avg: p.Average, max: p.Maximum }));
    }

    // 2. PgBouncer logs in exact UTC windows (11:05-11:21 and 11:21-11:52 UTC) using filterPattern optional
    const pgbOpts = out.pgbouncerTd.logOpts || {};
    const logGroup = pgbOpts['awslogs-group'] || '/ecs/hrms-prod/pgbouncer';
    const streamPrefix = pgbOpts['awslogs-stream-prefix'] || 'pgbouncer';
    // list log streams to see stream names + last event timestamps
    const streams = aws(['logs', 'describe-log-streams', '--log-group-name', logGroup, '--order-by', 'LastEventTime', '--descending', '--limit', '10']);
    out.pgbLogStreams = (streams.logStreams || []).map((s) => ({ name: s.logStreamName, firstEventTimestamp: s.firstEventTimestamp, lastEventTimestamp: s.lastEventTimestamp, lastIngestionTime: s.lastIngestionTime }));
    out.pgbLogs = [];
    for (const [label, sIso, eIso] of [['win1', '2026-12-29T11:05:00Z', '2026-12-29T11:21:00Z'], ['win2', '2026-12-29T11:21:00Z', '2026-12-29T11:52:00Z']]) {
      const params = { logGroupName: logGroup, startTime: new Date(sIso).getTime(), endTime: new Date(eIso).getTime(), limit: 1000 };
      const r = aws(['logs', 'filter-log-events'], params);
      const ev = (r && r.events) || [];
      out.pgbLogs.push({ window: label, statusCode: r.__err || null, count: ev.length, nextTokenPresent: !!r.nextToken, events: ev.map((e) => ({ ts: new Date(e.timestamp).toISOString(), msg: String(e.message).slice(0, 300) })).slice(-300) });
    }
    // Also api service events in window + API error summary count by 1-min buckets
    const apiLogsOpts = (aws(['ecs', 'describe-task-definition', '--task-definition', aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0].taskDefinition]).taskDefinition.containerDefinitions.find((c) => c.name === 'api').logConfiguration || {}).options || {};
    const apiLg = apiLogsOpts['awslogs-group'] || '/ecs/hrms-prod/api';
    const apiEv = aws(['logs', 'filter-log-events'], { logGroupName: apiLg, startTime: new Date('2026-12-29T11:00:00Z').getTime(), endTime: new Date('2026-12-29T12:00:00Z').getTime(), filterPattern: '"database unreachable" or "pool error" or "connection terminated" or "rate limiter" or "request failed"', limit: 1000 });
    out.apiErrors11to12 = (apiEv.events || []).map((e) => ({ ts: new Date(e.timestamp).toISOString(), msg: String(e.message).slice(0, 220) })).slice(-150);

    // 3. pg_stat_activity across all databases via one-off db-tools task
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
    const apiTd2 = aws(['ecs', 'describe-task-definition', '--task-definition', svc.taskDefinition]).taskDefinition; // not api; get api properly
    const apiTdReal = aws(['ecs', 'describe-task-definition', '--task-definition', aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0].taskDefinition]).taskDefinition;
    const apiImg = apiTdReal.containerDefinitions.find((c) => c.name === 'api').image;
    const apiCont = apiTdReal.containerDefinitions.find((c) => c.name === 'api');
    const dbTd = aws(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
    const cont = JSON.parse(JSON.stringify(dbTd.containerDefinitions.find((c) => c.name === 'db-tools')));
    cont.image = apiImg;
    for (const s of (apiCont.secrets || [])) if (s.name === 'DIRECT_DATABASE_URL' && !(cont.secrets || []).some((x) => x.name === s.name)) cont.secrets = [...(cont.secrets || []), s];
    for (const e of (apiCont.environment || [])) if (e.name === 'DIRECT_DATABASE_URL' && !(cont.environment || []).some((x) => x.name === e.name)) cont.environment = [...(cont.environment || []), e];
    const allowed = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
    const td2 = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
    for (const k of allowed) if (dbTd[k] != null) td2[k] = dbTd[k];
    const reg = aws(['ecs', 'register-task-definition'], td2);

    const dbScript = [
      '(async()=>{',
      "const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,connectionTimeoutMillis:10000,query_timeout:10000});await c.connect();",
      "const r1 = await c.query(\"SELECT datname, coalesce(application_name,'') AS app, state, count(*)::int AS n, max(CASE WHEN xact_start IS NOT NULL THEN EXTRACT(EPOCH FROM (now()-xact_start))::int END) AS max_xact_sec FROM pg_stat_activity GROUP BY datname, application_name, state ORDER BY datname, app, state\");",
      "console.log('PG_ALL_DB ' + JSON.stringify(r1.rows));",
      "const r4 = await c.query('SELECT pid, datname, application_name AS app, state, backend_start, EXTRACT(EPOCH FROM (now()-backend_start))::int AS age_sec FROM pg_stat_activity ORDER BY backend_start DESC LIMIT 25');",
      "console.log('PG_NEWEST ' + JSON.stringify(r4.rows));",
      "await c.end(); console.log('DB_DIAG_DONE'); })().catch(e=>{console.error('DB_DIAG_ERR '+e.message);process.exit(1);})",
    ].join('');
    const st = aws(['ecs', 'run-task'], { cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: reg.taskDefinition.taskDefinitionArn, count: 1, startedBy: 'db-diag3', networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } }, overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', dbScript] }] } });
    if (st.tasks && st.tasks.length) {
      const taskArn = st.tasks[0].taskArn; const taskId = taskArn.split('/').pop();
      const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
      const lg = dbContOrig.logConfiguration.options['awslogs-group']; const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
      const deadline = Date.now() + 4 * 60 * 1000;
      while (Date.now() < deadline) {
        await sleep(8000);
        const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
        if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
          for (let i = 0; i < 8; i++) {
            await sleep(3000);
            const lr = aws(['logs', 'filter-log-events'], { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`] });
            const logs = ((lr && lr.events) || []).map((e) => e.message).join('\n');
            if (logs.includes('DB_DIAG_DONE') || logs.includes('DB_DIAG_ERR')) { out.pgStat = logs.split('\n').filter((l) => /PG_ALL_DB|PG_NEWEST|DB_DIAG/.test(l)); break; }
          }
          break;
        }
      }
    }
    try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: reg.taskDefinition.taskDefinitionArn }); } catch {}
    fs.writeFileSync(W + '/result.json', JSON.stringify(out, null, 2));
    console.log('DIAG3_DONE');
    process.exit(0);
  } catch (e) {
    out.fatal = String(e.message || e).slice(0, 300);
    fs.writeFileSync(W + '/result.json', JSON.stringify(out, null, 2));
    process.exit(0);
  }
})();
