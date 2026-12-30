// Scoped cleanup for the temp company + temp client portal login created by verify.cjs.
// Closes/detaches ONLY the temp tenant, disables its test login row, deletes the temp
// Cognito user, and writes cleanup.json with proof. Always exits 0.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = '/tmp/cpv-cleanup';
const OUT = process.env.QA_OUT_DIR || '.qa-cpn/out';
const WORK = process.env.QA_WORKDIR || '.qa-cpn/work';
fs.mkdirSync(W, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

function readTemp() {
  for (const p of [`${WORK}/temp-cp.json`, `${OUT}/temp-cp.json`]) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
  }
  return null;
}

function aws(args, obj) {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  try {
    if (obj !== undefined) {
      fs.writeFileSync(W + '/in.json', JSON.stringify(obj));
      const o = execFileSync('aws', [...a, '--cli-input-json', `file://${W}/in.json`], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return o.trim() ? JSON.parse(o) : null;
    }
    const o = execFileSync('aws', a, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return o.trim() ? JSON.parse(o) : null;
  } catch (e) {
    const msg = `${e.stderr || ''} ${e.message || ''}`;
    const err = new Error(msg.slice(0, 500));
    err.stderr = String(e.stderr || '');
    throw err;
  }
}

(async () => {
  const result = { startedAt: new Date().toISOString() };
  const temp = readTemp();
  const valid = (x) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x || '');
  if (!temp || !valid(temp.tenantId)) {
    result.skipped = 'no temp tenant id';
    fs.writeFileSync(OUT + '/cleanup.json', JSON.stringify(result, null, 2));
    console.log('CP_CLEANUP_SKIP_NO_IDS');
    process.exit(0);
  }
  const id = temp.tenantId;
  const sub = valid(temp.clientSub) ? temp.clientSub : null;
  const email = typeof temp.clientEmail === 'string' ? temp.clientEmail : null;
  result.tempTenantId = id;
  result.hasClientSub = !!sub;

  let regArn = null;
  try {
    // ---- 1. DB cleanup through a one-off ECS task using the live API image + DIRECT_DATABASE_URL
    const buckets = (aws(['s3api', 'list-buckets']).Buckets || [])
      .map((b) => b.Name)
      .filter((n) => n.includes('tfstate'));
    let infra = null;
    for (const b of buckets) {
      for (const o of aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || []) {
        if (!o.Key.endsWith('.tfstate')) continue;
        execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, W + '/st.json', '--region', 'ap-south-1', '--quiet'], {
          stdio: 'ignore',
        });
        const st = JSON.parse(fs.readFileSync(W + '/st.json', 'utf8'));
        if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') {
          infra = {
            dbSg: st.outputs.pgbouncer_security_group_id.value,
            subnets: st.outputs.private_subnet_ids.value,
            dbTdArn: st.outputs.db_tools_task_definition_arn.value,
          };
        }
      }
    }
    if (!infra) throw new Error('infra outputs not found in terraform state');

    const apiSvc = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api'])
      .services[0];
    const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition])
      .taskDefinition;
    const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
    const apiImg = apiCont.image;

    // ---- 2. Cognito cleanup: resolve pool id from the live API task definition
    let poolId = null;
    for (const e of apiCont.environment || []) {
      if (e.name === 'COGNITO_USER_POOL_ID' && e.value) poolId = e.value;
    }
    if (!poolId) {
      for (const e of apiCont.environment || []) {
        if (e.name === 'COGNITO_ISSUER' && typeof e.value === 'string') {
          poolId = e.value.split('/').pop() || null;
        }
      }
    }
    result.cognitoPoolId = poolId;

    // ---- 3. One-off DB task
    const dbTd = aws(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
    const cont = JSON.parse(JSON.stringify(dbTd.containerDefinitions.find((c) => c.name === 'db-tools')));
    cont.image = apiImg;
    for (const s of apiCont.secrets || []) {
      if (s.name === 'DIRECT_DATABASE_URL' && !(cont.secrets || []).some((x) => x.name === s.name)) {
        cont.secrets = [...(cont.secrets || []), s];
      }
    }
    for (const e of apiCont.environment || []) {
      if (e.name === 'DIRECT_DATABASE_URL' && !(cont.environment || []).some((x) => x.name === e.name)) {
        cont.environment = [...(cont.environment || []), e];
      }
    }
    const allowed = [
      'family',
      'taskRoleArn',
      'executionRoleArn',
      'networkMode',
      'volumes',
      'placementConstraints',
      'requiresCompatibilities',
      'cpu',
      'memory',
      'pidMode',
      'ipcMode',
      'proxyConfiguration',
      'inferenceAccelerators',
      'ephemeralStorage',
      'runtimePlatform',
    ];
    const td = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
    for (const k of allowed) if (dbTd[k] != null) td[k] = dbTd[k];
    const reg = aws(['ecs', 'register-task-definition'], td);
    regArn = reg.taskDefinition.taskDefinitionArn;

    const subSql = sub
      ? `await c.query("UPDATE users SET status='DISABLED', updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status <> 'DISABLED'",['${id}','${sub}']);`
      : '';
    const userSql = sub
      ? `const u=await c.query("SELECT status FROM users WHERE tenant_id=$1 AND id=$2",['${id}','${sub}']);userStatus=u.rows[0]?.status??null;`
      : '';
    const script = `(async()=>{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:30000});await c.connect();const t0=await c.query("SELECT status FROM tenants WHERE id=$1",['${id}']);const a0=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${id}']);await c.query("DELETE FROM operator_tenant_access WHERE tenant_id=$1",['${id}']);await c.query("UPDATE tenants SET status='CLOSED', updated_at=now() WHERE id=$1 AND status <> 'CLOSED'",['${id}']);${subSql}await c.query("UPDATE app_sessions SET revoked_at=now() WHERE tenant_id=$1 AND revoked_at IS NULL",['${id}']);await c.query("UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id=$1",['${id}']);const t1=await c.query("SELECT status FROM tenants WHERE id=$1",['${id}']);const a1=await c.query("SELECT count(*)::int AS n FROM operator_tenant_access WHERE tenant_id=$1",['${id}']);const s1=await c.query("SELECT count(*)::int AS n FROM app_sessions WHERE tenant_id=$1 AND revoked_at IS NULL AND expires_at > now()",['${id}']);let userStatus=null;${userSql}console.log('CP_CLEANUP_JSON '+JSON.stringify({tempTenantId:'${id}',tempTenantStatusBefore:t0.rows[0]?.status,tempTenantStatus:t1.rows[0]?.status,operatorAccessRowsBefore:a0.rows[0].n,operatorAccessRowsRemaining:a1.rows[0].n,activeSessionsRemaining:s1.rows[0].n,clientDbStatus:userStatus}));await c.end();})().catch(e=>{console.error('CP_CLEANUP_ERR '+e.message);process.exit(1);})`;

    const st = aws(['ecs', 'run-task'], {
      cluster: 'hrms-prod-cluster',
      launchType: 'FARGATE',
      taskDefinition: regArn,
      count: 1,
      startedBy: 'qa-client-portal-cleanup',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: infra.subnets,
          securityGroups: [infra.dbSg],
          assignPublicIp: 'DISABLED',
        },
      },
      overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] },
    });
    const taskArn = st.tasks[0].taskArn;
    const taskId = taskArn.split('/').pop();
    const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
    const lg = dbContOrig.logConfiguration.options['awslogs-group'];
    const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
    const deadline = Date.now() + 3 * 60 * 1000;
    let dbDone = false;
    while (Date.now() < deadline) {
      await sleep(7000);
      const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
        await sleep(5000);
        const lr = aws(['logs', 'filter-log-events'], {
          logGroupName: lg,
          logStreamNames: [`${pref}/db-tools/${taskId}`],
          limit: 100,
        });
        const line = (lr.events || []).map((e) => e.message).find((m) => m.includes('CP_CLEANUP_JSON '));
        if (line) {
          Object.assign(result, JSON.parse(line.slice(line.indexOf('CP_CLEANUP_JSON ') + 'CP_CLEANUP_JSON '.length)));
          dbDone = true;
        }
        const errLine = (lr.events || []).map((e) => e.message).find((m) => m.includes('CP_CLEANUP_ERR '));
        if (errLine) result.dbError = errLine.slice(0, 300);
        console.log('CP_CLEANUP_DB_DONE ' + (line || 'NO_JSON'));
        break;
      }
    }
    result.dbCleanupDone = dbDone;

    // ---- 4. Delete the temp Cognito user (sub == username in this email-username pool)
    if (poolId) {
      let username = sub;
      if (!username && email) {
        try {
          const lu = aws(['cognito-idp', 'list-users', '--user-pool-id', poolId, '--filter', `email = "${email}"`]);
          username = lu?.Users?.[0]?.Username || null;
        } catch {}
      }
      result.cognitoUsernameResolved = !!username;
      if (username) {
        try {
          aws(['cognito-idp', 'admin-delete-user', '--user-pool-id', poolId, '--username', username]);
          result.cognitoDeleteCall = 'ok';
        } catch (e) {
          result.cognitoDeleteCall = /UserNotFound|not found/i.test(String(e.stderr || e.message))
            ? 'already_missing'
            : 'error:' + String(e.stderr || e.message).slice(0, 200);
        }
        try {
          aws(['cognito-idp', 'admin-get-user', '--user-pool-id', poolId, '--username', username]);
          result.cognitoUserLookup = 'STILL_EXISTS';
        } catch (e) {
          result.cognitoUserLookup = /UserNotFound|not found/i.test(String(e.stderr || e.message))
            ? 'MISSING'
            : 'UNKNOWN:' + String(e.stderr || e.message).slice(0, 200);
        }
        result.cognitoUserDeleted = result.cognitoUserLookup === 'MISSING';
      }
    }
  } catch (e) {
    result.fatal = String(e && e.stack ? e.stack : e).slice(0, 700);
    console.error('CP_CLEANUP_FATAL ' + result.fatal);
  } finally {
    if (regArn) {
      try {
        aws(['ecs', 'deregister-task-definition', { taskDefinition: regArn }]);
      } catch {}
    }
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(OUT + '/cleanup.json', JSON.stringify(result, null, 2));
    console.log('CP_CLEANUP_DONE ' + JSON.stringify(result).slice(0, 800));
  }
  process.exit(0);
})();
