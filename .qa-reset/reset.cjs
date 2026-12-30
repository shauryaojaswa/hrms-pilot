// One-time master maintenance on prod:
// 1) Close EVERY tenant, delete ALL operator_tenant_access rows, revoke ALL app_sessions,
//    clear ALL platform_operators.last_tenant_id, clear pending oauth_auth_requests
//    (all inside ONE transaction with post-checks before COMMIT).
// 2) ONLY AFTER dbOk: keep ONLY amit@hrlance.in in Cognito pool; verify master exists first.
// Never purges rows, never touches amit@hrlance.in password or status. Always exits 0.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = process.env.QA_OUT_DIR || '.qa-reset/out';
const W = '/tmp/reset-clean-start';
fs.mkdirSync(W, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

function aws(args, obj) {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj !== undefined) {
    fs.writeFileSync(W + '/in.json', JSON.stringify(obj));
    const o = execFileSync('aws', [...a, '--cli-input-json', `file://${W}/in.json`], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return o.trim() ? JSON.parse(o) : null;
  }
  const o = execFileSync('aws', a, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return o.trim() ? JSON.parse(o) : null;
}

function listAllUsers(poolId) {
  const all = [];
  let token = undefined;
  for (let page = 1; page <= 200; page++) {
    const req = { UserPoolId: poolId, Limit: 60 };
    if (token) req.PaginationToken = token;
    const r = aws(['cognito-idp', 'list-users'], req);
    all.push(...(r?.Users || []));
    token = r?.PaginationToken;
    if (!token) break;
  }
  return all;
}

(async () => {
  const result = { startedAt: new Date().toISOString(), dbOk: false, cognitoOk: false };
  let regArn = null;
  try {
    if (process.env.CONFIRM_RESET !== 'RESET-ALL-COMPANIES') {
      throw new Error('missing CONFIRM_RESET=RESET-ALL-COMPANIES guard');
    }

    // --- locate infra outputs ---
    const buckets = (aws(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
    let infra = null;
    for (const b of buckets) {
      for (const o of aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || []) {
        if (!o.Key.endsWith('.tfstate')) continue;
        execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, W + '/st.json', '--region', 'ap-south-1', '--quiet'], { stdio: 'ignore' });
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
    if (!infra) throw new Error('hrms-prod-cluster outputs not found in terraform state');

    const apiSvc = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
    const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
    const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
    const apiImg = apiCont.image;

    let poolId = null;
    for (const e of apiCont.environment || []) {
      if (e.name === 'COGNITO_USER_POOL_ID' && e.value) poolId = e.value;
      if (e.name === 'COGNITO_ISSUER' && e.value && !poolId) poolId = String(e.value).split('/').pop();
    }
    if (!poolId) throw new Error('COGNITO_USER_POOL_ID not found on API task def');
    result.poolId = poolId;
    result.apiImageBefore = apiImg;

    // --- one-off DB task ---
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
      'family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'volumes', 'placementConstraints',
      'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration',
      'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform',
    ];
    const td = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
    for (const k of allowed) if (dbTd[k] != null) td[k] = dbTd[k];
    const reg = aws(['ecs', 'register-task-definition'], td);
    regArn = reg.taskDefinition.taskDefinitionArn;

    const sqlJs = [
      "const pg=require('pg');",
      "const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:120000});",
      "await c.connect();",
      "try{",
      "await c.query('BEGIN');",
      "await c.query('SELECT pg_advisory_xact_lock(73929101)');",
      "const bTen=await c.query('SELECT count(*)::int AS total, count(*) FILTER (WHERE status <> \\'CLOSED\\')::int AS non_closed FROM tenants');",
      "const bAcc=await c.query('SELECT count(*)::int AS n FROM operator_tenant_access');",
      "const uTen=await c.query(\"UPDATE tenants SET status='CLOSED', updated_at=now() WHERE status <> 'CLOSED'\");",
      "const uAcc=await c.query('DELETE FROM operator_tenant_access');",
      "const uSes=await c.query('UPDATE app_sessions SET revoked_at=now() WHERE revoked_at IS NULL');",
      "const uLast=await c.query('UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id IS NOT NULL');",
      "const uOauth=await c.query('DELETE FROM oauth_auth_requests');",
      "const a=await c.query('SELECT count(*)::int AS total, count(*) FILTER (WHERE status = \\'CLOSED\\')::int AS closed, count(*) FILTER (WHERE status <> \\'CLOSED\\')::int AS non_closed FROM tenants');",
      "const aAcc=await c.query('SELECT count(*)::int AS n FROM operator_tenant_access');",
      "const aSes=await c.query('SELECT count(*)::int AS n FROM app_sessions WHERE revoked_at IS NULL');",
      "const aLast=await c.query('SELECT count(*)::int AS n FROM platform_operators WHERE last_tenant_id IS NOT NULL');",
      "const row={totalTenantsBefore:bTen.rows[0].total,nonClosedTenantsBefore:bTen.rows[0].non_closed,accessRowsBefore:bAcc.rows[0].n,closedUpdated:uTen.rowCount,accessDeleted:uAcc.rowCount,sessionsRevoked:uSes.rowCount,operatorLastTenantCleared:uLast.rowCount,oauthRequestsCleared:uOauth.rowCount,totalTenantsAfter:a.rows[0].total,closedTenantsAfter:a.rows[0].closed,nonClosedTenantsAfter:a.rows[0].non_closed,accessRowsAfter:aAcc.rows[0].n,unrevokedSessionsAfter:aSes.rows[0].n,operatorLastTenantNonNullAfter:aLast.rows[0].n};",
      "if(row.nonClosedTenantsAfter!==0 || row.totalTenantsAfter!==row.closedTenantsAfter || row.accessRowsAfter!==0 || row.operatorLastTenantNonNullAfter!==0){ await c.query('ROLLBACK'); throw new Error('post-check failed, rolled back: '+JSON.stringify(row)); }",
      "await c.query('COMMIT');",
      "console.log('RESET_DB_JSON '+JSON.stringify(row));",
      "}catch(e){ try{await c.query('ROLLBACK');}catch(_){} throw e; }finally{ await c.end(); }",
    ].join('');
    const script = `(async()=>{try{${sqlJs}}catch(e){console.error('RESET_DB_ERR '+e.message);process.exit(1);}})()`;

    const st = aws(['ecs', 'run-task'], {
      cluster: 'hrms-prod-cluster',
      launchType: 'FARGATE',
      taskDefinition: regArn,
      count: 1,
      startedBy: 'ops-reset-clean-start',
      networkConfiguration: {
        awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' },
      },
      overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] },
    });
    if (!st.tasks || !st.tasks.length) throw new Error('ecs run-task started 0 tasks: ' + JSON.stringify(st.failures || []));
    const taskArn = st.tasks[0].taskArn;
    const taskId = taskArn.split('/').pop();
    const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
    const lg = dbContOrig.logConfiguration.options['awslogs-group'];
    const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';

    const deadline = Date.now() + 6 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(8000);
      const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
      const t = d.tasks?.[0];
      if (t?.lastStatus === 'STOPPED') {
        await sleep(6000);
        const lr = aws(['logs', 'filter-log-events'], {
          logGroupName: lg,
          logStreamNames: [`${pref}/db-tools/${taskId}`],
          limit: 200,
        });
        const msgs = (lr.events || []).map((e) => e.message || '');
        const line = msgs.find((m) => m.includes('RESET_DB_JSON '));
        const errLine = msgs.find((m) => m.includes('RESET_DB_ERR '));
        if (line) {
          result.db = JSON.parse(line.slice(line.indexOf('RESET_DB_JSON ') + 'RESET_DB_JSON '.length));
          result.dbOk =
            result.db.nonClosedTenantsAfter === 0 &&
            result.db.totalTenantsAfter === result.db.closedTenantsAfter &&
            result.db.accessRowsAfter === 0 &&
            result.db.unrevokedSessionsAfter === 0 &&
            result.db.operatorLastTenantNonNullAfter === 0;
        }
        if (errLine) result.dbError = errLine.slice(0, 400);
        result.dbTaskStopCode = t.stoppedReason || '';
        result.dbTaskExitCode = t.containers?.find((x) => x.name === 'db-tools')?.exitCode;
        break;
      }
    }
    fs.writeFileSync(OUT + '/reset-result.json', JSON.stringify(result, null, 2));
    console.log('RESET_DB_STAGE ' + JSON.stringify({ dbOk: result.dbOk, db: result.db, dbError: result.dbError }));

    // --- Cognito cleanup ONLY if DB succeeded ---
    if (result.dbOk) {
      const usersBefore = listAllUsers(poolId);
      result.cognitoBeforeTotal = usersBefore.length;
      const emailOf = (u) => (u.Attributes || []).find((a) => a.Name === 'email')?.Value || '';
      const masters = usersBefore.filter((u) => emailOf(u).trim().toLowerCase() === 'amit@hrlance.in');
      if (masters.length !== 1) {
        result.cognitoError = `SAFETY ABORT: expected exactly 1 amit@hrlance.in user, found ${masters.length}; NO Cognito users deleted`;
      } else {
        result.masterUsernameKept = masters[0].Username;
        let deleted = 0, alreadyGone = 0;
        const errs = [];
        for (const u of usersBefore) {
          if (emailOf(u).trim().toLowerCase() === 'amit@hrlance.in') continue;
          try {
            aws(['cognito-idp', 'admin-delete-user'], { UserPoolId: poolId, Username: u.Username });
            deleted += 1;
          } catch (e) {
            const m = String(e.stderr || e.message || '');
            if (/UserNotFound|not found/i.test(m)) alreadyGone += 1;
            else errs.push({ username: String(u.Username).slice(0, 12) + '...', error: m.slice(0, 200) });
          }
        }
        result.cognitoDeletedCount = deleted;
        result.cognitoAlreadyMissingCount = alreadyGone;
        result.cognitoDeleteErrors = errs;
        const usersAfter = listAllUsers(poolId);
        result.cognitoRemainingTotal = usersAfter.length;
        result.cognitoRemainingNonMaster = usersAfter.filter((u) => emailOf(u).trim().toLowerCase() !== 'amit@hrlance.in').length;
        result.cognitoMasterStillPresent = usersAfter.some((u) => emailOf(u).trim().toLowerCase() === 'amit@hrlance.in');
        result.cognitoOk =
          result.cognitoRemainingNonMaster === 0 &&
          result.cognitoMasterStillPresent === true &&
          errs.length === 0;
      }
    }
  } catch (e) {
    result.fatal = String(e && e.stack ? e.stack : e).slice(0, 1000);
    console.error('RESET_FATAL ' + result.fatal);
  } finally {
    if (regArn) {
      try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {}
    }
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(OUT + '/reset-result.json', JSON.stringify(result, null, 2));
    console.log('RESET_RESULT ' + JSON.stringify({ dbOk: result.dbOk, cognitoOk: result.cognitoOk, db: result.db, cognitoBeforeTotal: result.cognitoBeforeTotal, cognitoDeletedCount: result.cognitoDeletedCount, cognitoRemainingTotal: result.cognitoRemainingTotal, cognitoRemainingNonMaster: result.cognitoRemainingNonMaster, cognitoMasterStillPresent: result.cognitoMasterStillPresent, cognitoError: result.cognitoError, fatal: result.fatal }));
  }
  process.exit(0);
})();
