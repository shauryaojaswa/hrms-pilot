// Scoped cleanup after client-address E2E: closes ONLY temp companies A & B
// (refuses to run if any OTHER non-CLOSED tenant or foreign access row exists),
// revokes temp sessions, removes temp operator access, then deletes ONLY the
// exact temp client Cognito user (verified by email) and proves pool has ONLY master.
// Always exits 0; writes cleanup.json.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = process.env.QA_OUT_DIR || '.qa-cae2e/out';
const WDIR = process.env.QA_WORKDIR || '.qa-cae2e/work';
const TMP = '/tmp/cae2e-cleanup';
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

function readState() {
  for (const p of [`${WDIR}/temp-cae2e.json`, `${OUT}/temp-cae2e.json`]) {
    try { if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  }
  return null;
}

function aws(args, obj) {
  const a = [...args, '--region', 'ap-south-1', '--output', 'json'];
  if (obj !== undefined) {
    fs.writeFileSync(TMP + '/in.json', JSON.stringify(obj));
    const o = execFileSync('aws', [...a, '--cli-input-json', `file://${TMP}/in.json`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return o.trim() ? JSON.parse(o) : null;
  }
  const o = execFileSync('aws', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return o.trim() ? JSON.parse(o) : null;
}

function listAllUsers(poolId) {
  const all = [];
  let token;
  for (let p = 1; p <= 100; p++) {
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
  const state = readState();
  const validUuid = (x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x || '');

  try {
    if (!state || !validUuid(state.tenantAId) || !validUuid(state.tenantBId)) {
      result.skipped = 'no valid temp company IDs (nothing created or no state)';
      result.dbOk = true;
    } else {
      const idA = state.tenantAId, idB = state.tenantBId;
      result.tenantAId = idA; result.tenantBId = idB;

      const buckets = (aws(['s3api', 'list-buckets']).Buckets || []).map((b) => b.Name).filter((n) => n.includes('tfstate'));
      let infra = null;
      for (const b of buckets) {
        for (const o of aws(['s3api', 'list-objects-v2', '--bucket', b]).Contents || []) {
          if (!o.Key.endsWith('.tfstate')) continue;
          execFileSync('aws', ['s3', 'cp', `s3://${b}/${o.Key}`, TMP + '/st.json', '--region', 'ap-south-1', '--quiet'], { stdio: 'ignore' });
          const st = JSON.parse(fs.readFileSync(TMP + '/st.json', 'utf8'));
          if (st.outputs?.ecs_cluster_name?.value === 'hrms-prod-cluster') {
            infra = { dbSg: st.outputs.pgbouncer_security_group_id.value, subnets: st.outputs.private_subnet_ids.value, dbTdArn: st.outputs.db_tools_task_definition_arn.value };
          }
        }
      }
      if (!infra) throw new Error('infra outputs not found');

      const apiSvc = aws(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api']).services[0];
      const apiTd = aws(['ecs', 'describe-task-definition', '--task-definition', apiSvc.taskDefinition]).taskDefinition;
      const apiCont = apiTd.containerDefinitions.find((c) => c.name === 'api');
      const apiImg = apiCont.image;
      let poolId = null;
      for (const e of apiCont.environment || []) {
        if (e.name === 'COGNITO_USER_POOL_ID' && e.value) poolId = e.value;
        if (e.name === 'COGNITO_ISSUER' && e.value && !poolId) poolId = String(e.value).split('/').pop();
      }
      result.poolId = poolId;

      const dbTd = aws(['ecs', 'describe-task-definition', '--task-definition', infra.dbTdArn]).taskDefinition;
      const cont = JSON.parse(JSON.stringify(dbTd.containerDefinitions.find((c) => c.name === 'db-tools')));
      cont.image = apiImg;
      for (const s of apiCont.secrets || []) if (s.name === 'DIRECT_DATABASE_URL' && !(cont.secrets || []).some((x) => x.name === s.name)) cont.secrets = [...(cont.secrets || []), s];
      for (const e of apiCont.environment || []) if (e.name === 'DIRECT_DATABASE_URL' && !(cont.environment || []).some((x) => x.name === e.name)) cont.environment = [...(cont.environment || []), e];
      const allowed = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'pidMode', 'ipcMode', 'proxyConfiguration', 'inferenceAccelerators', 'ephemeralStorage', 'runtimePlatform'];
      const td = { containerDefinitions: dbTd.containerDefinitions.map((c) => (c.name === 'db-tools' ? cont : c)) };
      for (const k of allowed) if (dbTd[k] != null) td[k] = dbTd[k];
      const reg = aws(['ecs', 'register-task-definition'], td);
      regArn = reg.taskDefinition.taskDefinitionArn;

      const sub = validUuid(state.clientSub) ? state.clientSub : null;
      const subSql = sub
        ? `await c.query("UPDATE users SET status='DISABLED', updated_at=now() WHERE id=$1 AND tenant_id IN ($2,$3)",['${sub}','${idA}','${idB}']);`
        : '';
      const userCheckSql = sub
        ? `const u=await c.query("SELECT status FROM users WHERE id=$1",['${sub}']);clientDbStatus=u.rows[0]?.status??null;`
        : '';

      const script = `(async()=>{try{const pg=require('pg');const c=new pg.Client({connectionString:process.env.DIRECT_DATABASE_URL||process.env.DATABASE_URL,query_timeout:60000});await c.connect();try{await c.query('BEGIN');const openQ=await c.query("SELECT id FROM tenants WHERE status <> 'CLOSED'");const openIds=openQ.rows.map(r=>r.id);const allowedSet=new Set(['${idA}','${idB}']);const foreignOpen=openIds.filter(x=>!allowedSet.has(x));const accQ=await c.query('SELECT DISTINCT tenant_id FROM operator_tenant_access');const foreignAcc=accQ.rows.map(r=>r.tenant_id).filter(x=>!allowedSet.has(x));if(foreignOpen.length||foreignAcc.length){await c.query('ROLLBACK');console.log('CA_CLEANUP_JSON '+JSON.stringify({safetyAbort:true,foreignOpenCount:foreignOpen.length,foreignAccessCount:foreignAcc.length}));await c.end();process.exit(0);}await c.query('DELETE FROM operator_tenant_access WHERE tenant_id IN ($1,$2)',['${idA}','${idB}']);await c.query("UPDATE tenants SET status='CLOSED', updated_at=now() WHERE id IN ($1,$2) AND status <> 'CLOSED'",['${idA}','${idB}']);await c.query("UPDATE app_sessions SET revoked_at=now() WHERE tenant_id IN ($1,$2) AND revoked_at IS NULL",['${idA}','${idB}']);await c.query('UPDATE platform_operators SET last_tenant_id=NULL WHERE last_tenant_id IN ($1,$2)',['${idA}','${idB}']);await c.query('DELETE FROM oauth_auth_requests');${subSql}const a=await c.query("SELECT count(*)::int AS open FROM tenants WHERE status <> 'CLOSED'");const aAcc=await c.query('SELECT count(*)::int AS n FROM operator_tenant_access');const aSes=await c.query('SELECT count(*)::int AS n FROM app_sessions WHERE revoked_at IS NULL');const tA=await c.query('SELECT status FROM tenants WHERE id=$1',['${idA}']);const tB=await c.query('SELECT status FROM tenants WHERE id=$1',['${idB}']);let clientDbStatus=null;${userCheckSql}await c.query('COMMIT');console.log('CA_CLEANUP_JSON '+JSON.stringify({safetyAbort:false,tempAStatus:tA.rows[0]?.status,tempBStatus:tB.rows[0]?.status,nonClosedTenantsAfter:a.rows[0].open,operatorAccessRowsAfter:aAcc.rows[0].n,unrevokedSessionsAfter:aSes.rows[0].n,clientDbStatus}));await c.end();}catch(e){try{await c.query('ROLLBACK');}catch(_){}throw e;}}catch(e){console.error('CA_CLEANUP_ERR '+e.message);process.exit(1);}})()`;

      const st = aws(['ecs', 'run-task'], {
        cluster: 'hrms-prod-cluster', launchType: 'FARGATE', taskDefinition: regArn, count: 1,
        startedBy: 'qa-client-address-cleanup',
        networkConfiguration: { awsvpcConfiguration: { subnets: infra.subnets, securityGroups: [infra.dbSg], assignPublicIp: 'DISABLED' } },
        overrides: { containerOverrides: [{ name: 'db-tools', command: ['node', '-e', script] }] },
      });
      const taskArn = st.tasks[0].taskArn, taskId = taskArn.split('/').pop();
      const dbContOrig = dbTd.containerDefinitions.find((c) => c.name === 'db-tools');
      const lg = dbContOrig.logConfiguration.options['awslogs-group'];
      const pref = dbContOrig.logConfiguration.options['awslogs-stream-prefix'] || 'db-tools';
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        await sleep(7000);
        const d = aws(['ecs', 'describe-tasks', '--cluster', 'hrms-prod-cluster', '--tasks', taskArn]);
        if (d.tasks?.[0]?.lastStatus === 'STOPPED') {
          await sleep(5000);
          const lr = aws(['logs', 'filter-log-events'], { logGroupName: lg, logStreamNames: [`${pref}/db-tools/${taskId}`], limit: 100 });
          const line = (lr.events || []).map((e) => e.message || '').find((m) => m.includes('CA_CLEANUP_JSON '));
          if (line) {
            const parsed = JSON.parse(line.slice(line.indexOf('CA_CLEANUP_JSON ') + 'CA_CLEANUP_JSON '.length));
            Object.assign(result, parsed);
            result.dbOk = parsed.safetyAbort === false && parsed.nonClosedTenantsAfter === 0 && parsed.operatorAccessRowsAfter === 0 && parsed.tempAStatus === 'CLOSED' && parsed.tempBStatus === 'CLOSED';
          }
          break;
        }
      }
    }

    // Cognito cleanup (safe even if no companies created)
    if (poolId) {
      const poolAfterGuard = listAllUsers(poolId);
      const emailOf = (u) => (u.Attributes || []).find((a) => a.Name === 'email')?.Value || '';
      const masterU = poolAfterGuard.filter((u) => emailOf(u).trim().toLowerCase() === 'amit@hrlance.in');
      result.masterCountAtStartOfCognitoCleanup = masterU.length;
      if (masterU.length !== 1) {
        result.cognitoSafetyAbort = 'master user count not 1 — no Cognito deletion attempted';
      } else {
        const masterUsername = masterU[0].Username;
        const expectedEmail = typeof state?.clientEmail === 'string' ? state.clientEmail.toLowerCase() : null;
        const toDelete = [];
        if (state && validUuid(state.clientSub) && state.clientSub !== masterUsername) {
          try {
            const g = aws(['cognito-idp', 'admin-get-user'], { UserPoolId: poolId, Username: state.clientSub });
            const em = (g.UserAttributes || []).find((a) => a.Name === 'email')?.Value || '';
            if (expectedEmail && em.toLowerCase() === expectedEmail && g.Username !== masterUsername) toDelete.push(g.Username);
            else result.cognitoSkipReason = 'fetched user email did not match temp email';
          } catch (e) {
            if (!/UserNotFound|not found/i.test(String(e.stderr || e.message))) result.cognitoGetError = String(e.stderr || e.message).slice(0, 200);
          }
        } else if (expectedEmail) {
          const matches = poolAfterGuard.filter((u) => emailOf(u).toLowerCase() === expectedEmail && u.Username !== masterUsername);
          for (const m of matches) toDelete.push(m.Username);
        }
        result.cognitoCandidatesFound = toDelete.length;
        let deleted = 0;
        for (const uname of toDelete) {
          aws(['cognito-idp', 'admin-delete-user'], { UserPoolId: poolId, Username: uname });
          deleted += 1;
        }
        result.cognitoDeleted = deleted;
        const usersEnd = listAllUsers(poolId);
        result.poolTotalAfter = usersEnd.length;
        result.poolOnlyMaster = usersEnd.length === 1 && emailOf(usersEnd[0]).toLowerCase() === 'amit@hrlance.in';
        result.cognitoOk = result.poolOnlyMaster === true;
        result.cognitoUserDeleted = result.cognitoOk && (toDelete.length === 0 || result.cognitoDeleted > 0);
        // Confirm temp user actually gone by admin-get-user on clientSub when it existed
        if (state && validUuid(state.clientSub)) {
          try {
            aws(['cognito-idp', 'admin-get-user'], { UserPoolId: poolId, Username: state.clientSub });
            result.cognitoUserDeleted = false;
          } catch (e) {
            if (/UserNotFound|not found/i.test(String(e.stderr || e.message))) result.cognitoUserDeleted = result.cognitoUserDeleted === true;
            else result.cognitoUserDeleted = false;
          }
        }
      }
    }
  } catch (e) {
    result.fatal = String(e && e.stack ? e.stack : e).slice(0, 800);
    console.error('CA_CLEANUP_FATAL ' + result.fatal);
  } finally {
    if (regArn) { try { aws(['ecs', 'deregister-task-definition'], { taskDefinition: regArn }); } catch {} }
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(OUT + '/cleanup.json', JSON.stringify(result, null, 2));
    console.log('CA_CLEANUP_DONE ' + JSON.stringify(result));
  }
  process.exit(0);
})();
