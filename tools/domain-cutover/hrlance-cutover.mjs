#!/usr/bin/env node
/**
 * hrlance.in production domain + `hrlance` brand cutover runner (run-later kit).
 *
 * SAFE BY DEFAULT:
 *   node tools/domain-cutover/hrlance-cutover.mjs
 *     -> read-only preflight (--dry-run). Verifies Route 53 zone, ACM certificate,
 *        mirrored mail records on Route 53 nameservers, ECR images for the verified
 *        commit SHA, prod.tfvars presence and `terraform validate`.
 *        Makes ZERO AWS changes and NEVER edits prod.tfvars.
 *
 *   node tools/domain-cutover/hrlance-cutover.mjs --apply
 *     -> real staged cutover. Run ONLY after the 4 Route 53 nameservers have been
 *        pasted into hrlance.in's nameserver settings at the registrar.
 *
 * Optional flags:
 *   --sha <fullCommitSha>   Override image tag (default: release.json verifiedCommitSha).
 *                           Both hrms-prod-api:<sha> and hrms-prod-web:<sha> must already exist in ECR.
 *
 * Every real Terraform apply goes through a saved planfile checked with
 * `terraform show -json` against a strict per-phase allow-list before applying.
 * Unrelated pre-existing diffs (RDS parameter group, SES configuration set) are
 * never targeted or modified.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { queryDelegationNsAtParents } from './dns-delegation.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..', '..');
const TF_DIR = path.join(REPO, 'infra', 'terraform');
const TFVARS = path.join(TF_DIR, 'envs', 'prod.tfvars');
const RELEASE = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, 'release.json'), 'utf8'));

const APPLY = process.argv.includes('--apply') && !process.argv.includes('--dry-run');
const shaIdx = process.argv.indexOf('--sha');
const IMAGE_SHA = shaIdx >= 0 ? process.argv[shaIdx + 1] : RELEASE.verifiedCommitSha;

const WORK_DIR = process.env.HRMS_CUTOVER_WORK_DIR || path.join(os.tmpdir(), 'hrlance-domain-cutover');
fs.mkdirSync(WORK_DIR, { recursive: true });

const localCredConfig = 'D:\\code\\cache\\temp\\opencode\\aws-tf-config';
function buildEnv() {
  const env = { ...process.env, TF_IN_AUTOMATION: 'true' };
  if (env.AWS_CONFIG_FILE) {
    // Caller explicitly chose a config file: honour it; drop stale exported static keys if it uses credential_process.
    delete env.AWS_ACCESS_KEY_ID; delete env.AWS_SECRET_ACCESS_KEY; delete env.AWS_SESSION_TOKEN;
  } else if (fs.existsSync(localCredConfig)) {
    env.AWS_CONFIG_FILE = localCredConfig;
    env.AWS_PROFILE = 'default';
    delete env.AWS_ACCESS_KEY_ID; delete env.AWS_SECRET_ACCESS_KEY; delete env.AWS_SESSION_TOKEN;
  } else {
    // Honour whatever AWS credentials the operator loaded (e.g. infra/scripts/aws-env.ps1, SSO, env keys).
  }
  if (!env.AWS_REGION && !env.AWS_DEFAULT_REGION) {
    env.AWS_REGION = 'ap-south-1';
    env.AWS_DEFAULT_REGION = 'ap-south-1';
  }
  return env;
}
const ENV = buildEnv();

function findTerraform() {
  if (process.env.TERRAFORM_BIN && fs.existsSync(process.env.TERRAFORM_BIN)) return process.env.TERRAFORM_BIN;
  const localWin = 'C:\\Users\\ojaswa\\.local\\bin\\terraform.exe';
  if (process.platform === 'win32' && fs.existsSync(localWin)) return localWin;
  const probe = spawnSync('terraform', ['version', '-json'], { encoding: 'utf8', timeout: 20000 });
  if (probe.status !== 0) throw new Error('terraform CLI not found on PATH — set TERRAFORM_BIN=/path/to/terraform');
  return 'terraform';
}
const TF = findTerraform();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || REPO, env: ENV, input: opts.input,
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout || 300000,
  });
  return { status: r.status === null ? -1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const tf = (args, opts = {}) => run(TF, args, { ...opts, cwd: TF_DIR });
function awsJson(args, opts = {}) {
  const r = run('aws', [...args, '--region', 'ap-south-1', '--no-cli-pager', '--output', 'json'], opts);
  if (r.status !== 0) throw new Error('aws failed ' + args.slice(0, 3).join(' ') + ': ' + r.stderr.slice(-400));
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

function toHcl(v) {
  if (typeof v === 'string') return JSON.stringify(v).replace(/\$\{/g, '$${');
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map(toHcl).join(', ') + ']';
  if (v && typeof v === 'object') return '{ ' + Object.entries(v).map(([k, val]) => `${k} = ${toHcl(val)}`).join(', ') + ' }';
  throw new Error('Unsupported HCL value');
}

function readPreserveMailFromRoute53() {
  const zoneId = RELEASE.route53ZoneId;
  const data = awsJson(['route53', 'list-resource-record-sets', '--hosted-zone-id', zoneId, '--max-items', '300']);
  const sets = data.ResourceRecordSets || [];
  const apex = RELEASE.route53Nameservers ? `${new URL(RELEASE.canonicalOrigin).hostname}.` : 'hrlance.in.';
  const domainFqdn = apex.toLowerCase();
  const unwrap = (val) => (val.startsWith('"') && val.endsWith('"') ? val.slice(1, -1) : val);
  const mxRec = sets.find((s) => s.Type === 'MX' && s.Name.toLowerCase() === domainFqdn);
  const preserveMailMx = mxRec ? (mxRec.ResourceRecords || []).map((r) => {
    const [p, ...h] = r.Value.trim().split(/\s+/);
    return { priority: Number(p), host: h.join(' ') };
  }).sort((a, b) => a.priority - b.priority) : [];
  const preserveApexTxt = sets.filter((s) => s.Type === 'TXT' && s.Name.toLowerCase() === domainFqdn)
    .flatMap((s) => (s.ResourceRecords || []).map((r) => unwrap(r.Value)));
  const preserveSubdomainTxt = {};
  for (const s of sets.filter((x) => x.Type === 'TXT' && x.Name.toLowerCase() !== domainFqdn)) {
    const rel = s.Name.toLowerCase().endsWith('.' + domainFqdn) ? s.Name.slice(0, s.Name.length - domainFqdn.length - 1) : s.Name;
    if (!preserveSubdomainTxt[rel]) preserveSubdomainTxt[rel] = [];
    for (const r of s.ResourceRecords || []) preserveSubdomainTxt[rel].push(unwrap(r.Value));
  }
  return { preserveMailMx, preserveApexTxt, preserveSubdomainTxt };
}

function setTfvars(vars) {
  const lines = fs.readFileSync(TFVARS, 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(vars)) {
    const idx = lines.findIndex((l) => new RegExp('^\\s*' + key + '\\s*=').test(l));
    const line = `${key} = ${toHcl(value)}`;
    if (idx >= 0) lines[idx] = line; else lines.push(line);
  }
  fs.writeFileSync(TFVARS, lines.join('\n'), 'utf8');
}

async function targetedApply(label, targets, allowFn) {
  const planFile = path.join(WORK_DIR, `${label}.tfplan`);
  const args = ['plan', '-var-file=envs/prod.tfvars', '-input=false', '-no-color', '-lock-timeout=90s', `-out=${planFile}`];
  for (const t of targets) args.push(`-target=${t}`);
  const p = tf(args, { timeout: 900000 });
  fs.writeFileSync(path.join(WORK_DIR, `${label}-plan.log`), p.stdout + '\n---STDERR---\n' + p.stderr, 'utf8');
  if (p.status !== 0) throw new Error(`${label} plan failed:\n` + p.stderr.slice(-2500) + '\n' + p.stdout.slice(-1500));

  const sh = tf(['show', '-json', planFile], { timeout: 120000 });
  if (sh.status !== 0) throw new Error(`${label} show -json failed: ` + sh.stderr.slice(-500));
  const pj = JSON.parse(sh.stdout);
  const nonNoop = (pj.resource_changes || [])
    .map((c) => ({ address: c.address, type: c.type, actions: c.change.actions }))
    .filter((c) => !(c.actions.length === 1 && c.actions[0] === 'no-op'));
  console.log(`PLAN_${label}=` + JSON.stringify(nonNoop));
  if (nonNoop.length === 0) { console.log(`APPLY_${label}_SKIP_NO_CHANGES`); return; }
  const bad = nonNoop.filter((c) => !allowFn(c));
  if (bad.length) throw new Error(`${label} REFUSING_PLAN unexpected resource actions: ` + JSON.stringify(bad));

  const a = tf(['apply', '-input=false', '-no-color', planFile], { timeout: 2700000 });
  fs.writeFileSync(path.join(WORK_DIR, `${label}-apply.log`), a.stdout + '\n---STDERR---\n' + a.stderr, 'utf8');
  console.log(a.stdout.split('\n').filter((l) => /Apply complete|Error|complete after/.test(l)).slice(-15).join('\n'));
  if (a.status !== 0) throw new Error(`${label} apply failed — logs in ${WORK_DIR}`);
}
const isCreateOnly = (c) => c.actions.length === 1 && c.actions[0] === 'create';

async function publicFetch(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  } catch (e) {
    return { status: 0, text: String(e.message || e), headers: new Headers() };
  }
}

async function tldDelegationNs(domainName) {
  const r = await queryDelegationNsAtParents(domainName);
  return r.ns || [];
}

async function dryRun() {
  console.log('=== HRLANCE.IN CUTOVER PREFLIGHT (READ-ONLY — NO CHANGES) ===');
  const domain = new URL(RELEASE.canonicalOrigin).hostname;
  const zone = awsJson(['route53', 'get-hosted-zone', '--id', RELEASE.route53ZoneId]);
  const zoneNs = (zone.DelegationSet?.NameServers || []).map((s) => s.toLowerCase().replace(/\.$/, '')).sort();
  const expectedNs = [...RELEASE.route53Nameservers].map((s) => s.toLowerCase()).sort();
  const zoneOk = zone.HostedZone?.Name === `${domain}.` && JSON.stringify(zoneNs) === JSON.stringify(expectedNs);

  const cert = awsJson(['acm', 'describe-certificate', '--certificate-arn', RELEASE.acmCertificateArn]);
  const certStatus = cert.Certificate?.Status;
  const certNames = [cert.Certificate?.DomainName, ...(cert.Certificate?.SubjectAlternativeNames || [])].sort();
  const certDomainsOk = certNames.includes(domain) && certNames.includes(`api.${domain}`) && certNames.includes(`www.${domain}`) && certStatus !== 'FAILED';

  // Check mail records on an authoritative Route 53 nameserver directly.
  const ip = (await dns.resolve4(expectedNs[0]))[0];
  const r = new dns.Resolver({ timeout: 8000, tries: 3 });
  r.setServers([ip]);
  const rMx = await r.resolveMx(domain);
  const mxSetExpected = new Set(RELEASE.expectedMailMx.map((m) => `${m.priority} ${m.host}`));
  const mxSetR53 = new Set(rMx.map((m) => `${m.priority} ${m.exchange}`));
  const mxOk = mxSetExpected.size === mxSetR53.size && [...mxSetExpected].every((x) => mxSetR53.has(x));
  const rTxt = await r.resolveTxt(domain);
  const spfOk = rTxt.some((parts) => parts.join('') === RELEASE.expectedSpf);
  let dkimOk = false;
  try { dkimOk = (await r.resolveTxt(`google._domainkey.${domain}`)).length > 0; } catch { dkimOk = false; }

  const ecrImages = [];
  for (const repoName of ['hrms-prod-api', 'hrms-prod-web']) {
    const imgs = awsJson(['ecr', 'describe-images', '--repository-name', repoName, '--image-ids', `imageTag=${IMAGE_SHA}`]);
    ecrImages.push({ repo: repoName, tag: IMAGE_SHA, exists: (imgs.imageDetails || []).length > 0 });
  }

  const v = tf(['validate', '-no-color']);
  let currentNs = [];
  try { currentNs = await tldDelegationNs(domain); } catch { currentNs = []; }
  const expectedSet = new Set(expectedNs);
  const alreadyDelegated = currentNs.length >= 3 && currentNs.every((n) => expectedSet.has(n));

  const pass = zoneOk && certDomainsOk && mxOk && spfOk && dkimOk && ecrImages.every((e) => e.exists) && v.status === 0 && fs.existsSync(TFVARS);
  const report = {
    dryRun: true, pass, domain, imageShaToDeploy: IMAGE_SHA,
    route53ZoneOk: zoneOk, acmStatus: certStatus, acmDomainNamesOk: certDomainsOk,
    mailRecordsOnRoute53Verified: { mxMatch: mxOk, spfMatch: spfOk, dkimPresent: dkimOk },
    ecrImagesExist: ecrImages, terraformValidateExit: v.status, prodTfvarsPresent: fs.existsSync(TFVARS),
    currentPublicDelegationNsAtParentTld: currentNs, alreadyDelegatedToRoute53: alreadyDelegated,
    nextStep: pass
      ? (alreadyDelegated
        ? 'Nameservers are already delegated to Route 53. Re-run with --apply to complete cutover.'
        : 'Preflight passed. Paste the 4 Route 53 nameservers at your registrar (see tools/domain-cutover/README.md), then run with --apply.')
      : 'Fix failing preflight items before running --apply.',
  };
  console.log('PREFLIGHT_REPORT=' + JSON.stringify(report, null, 2));
  process.exit(pass ? 0 : 1);
}

async function applyCutover() {
  if (!fs.existsSync(TFVARS)) throw new Error('prod.tfvars missing at ' + TFVARS);
  // Timestamped backup outside repo (never committed).
  const backupPath = path.join(WORK_DIR, `prod.tfvars.pre-cutover-${Date.now()}.bak`);
  fs.copyFileSync(TFVARS, backupPath);
  console.log('TFVARS_BACKUP_SAVED=' + backupPath);

  for (const repoName of ['hrms-prod-api', 'hrms-prod-web']) {
    const imgs = awsJson(['ecr', 'describe-images', '--repository-name', repoName, '--image-ids', `imageTag=${IMAGE_SHA}`]);
    if (!(imgs.imageDetails || []).length) throw new Error(`ECR image missing ${repoName}:${IMAGE_SHA}`);
  }
  console.log('IMAGES_VERIFIED_IN_ECR sha=' + IMAGE_SHA);

  const domain = new URL(RELEASE.canonicalOrigin).hostname;
  const expectedNs = [...RELEASE.route53Nameservers].map((n) => n.toLowerCase());
  const expectedSet = new Set(expectedNs);
  const certArn = RELEASE.acmCertificateArn;
  const mailPreserve = readPreserveMailFromRoute53();

  console.log('PHASE_A waiting for parent TLD NS delegation to Route 53 (up to 30 min)...');
  let delegated = false;
  for (let i = 0; i < 90; i++) {
    let nsList = [];
    try { nsList = await tldDelegationNs(domain); } catch {}
    const clean = [...new Set(nsList.map((n) => n.toLowerCase().replace(/\.$/, '')))].sort();
    const matched = clean.length >= 3 && clean.every((n) => expectedSet.has(n));
    console.log(`DELEGATION_CHECK ${i}: delegated=${matched} ns=${JSON.stringify(clean)}`);
    if (matched) { delegated = true; break; }
    await sleep(20000);
  }
  if (!delegated) throw new Error('NS delegation did not reach Route 53 at parent TLD within 30 min — confirm nameservers saved at registrar. prod.tfvars unchanged.');

  setTfvars({
    route53_manage_zone: true,
    preserve_mail_mx: mailPreserve.preserveMailMx,
    preserve_apex_txt: mailPreserve.preserveApexTxt,
    preserve_subdomain_txt: mailPreserve.preserveSubdomainTxt,
    domain_name: domain,
    app_origin: RELEASE.canonicalOrigin,
    api_public_base_url: RELEASE.canonicalOrigin,
    cors_origins: `${RELEASE.canonicalOrigin},https://www.${domain}`,
    use_cloudfront: false,
    certificate_arn: certArn,
    api_pool_max: 25,
    rate_limit_pool_max: 4,
  });

  await targetedApply('B-acm-validation', ['aws_acm_certificate_validation.app'], (c) => c.type === 'aws_acm_certificate_validation' && isCreateOnly(c));
  const certDesc = awsJson(['acm', 'describe-certificate', '--certificate-arn', certArn]);
  if (certDesc.Certificate?.Status !== 'ISSUED') throw new Error('ACM cert not ISSUED after validation: ' + certDesc.Certificate?.Status);
  console.log('ACM_CERT_ISSUED=' + certArn);

  await targetedApply('C-https-listener-and-rules', [
    'aws_lb_listener.https', 'aws_lb_listener_rule.web', 'aws_lb_listener_rule.api',
    'aws_lb_listener_rule.web_www_redirect', 'aws_lb_listener_rule.api_paths_on_apex',
  ], (c) => {
    const ok = new Set([
      'aws_lb_listener.https', 'aws_lb_listener_rule.web', 'aws_lb_listener_rule.api',
      'aws_lb_listener_rule.web_www_redirect', 'aws_lb_listener_rule.api_paths_on_apex',
    ]);
    return ok.has(c.address.replace(/\[\d+\]$/, '')) && isCreateOnly(c);
  });

  console.log('HTTPS_EDGE_CHECK before rolling ECS (old images still serving)...');
  let edgeReady = false;
  for (let i = 0; i < 30; i++) {
    const h1 = await publicFetch(`https://${domain}/health`);
    const h2 = await publicFetch(`https://api.${domain}/health`);
    const w1 = await publicFetch(`https://${domain}/login`);
    const ok = h1.status === 200 && h2.status === 200 && w1.status === 200 && w1.text.includes('<html');
    console.log(`HTTPS_PROBE ${i}: apex/health=${h1.status} api/health=${h2.status} apex/login=${w1.status}`);
    if (ok) { edgeReady = true; break; }
    await sleep(10000);
  }
  if (!edgeReady) throw new Error('HTTPS edge not healthy before ECS cutover — stopping safely (old CloudFront/HTTP path untouched).');

  setTfvars({ image_tag: IMAGE_SHA, web_image_tag: IMAGE_SHA });
  const tdBases = new Set(['aws_ecs_task_definition.api', 'aws_ecs_task_definition.web', 'aws_ecs_task_definition.worker']);
  const svcBases = new Set(['aws_ecs_service.api', 'aws_ecs_service.web', 'aws_ecs_service.worker']);
  await targetedApply('D-ecs-and-cognito', [...tdBases, ...svcBases, 'aws_cognito_user_pool_client.spa'], (c) => {
    const base = c.address.replace(/\[\d+\]$/, '');
    if (tdBases.has(base)) return c.actions.every((a) => a === 'create' || a === 'delete');
    if (svcBases.has(base)) return c.actions.length === 1 && c.actions[0] === 'update';
    if (base === 'aws_cognito_user_pool_client.spa') return c.actions.length === 1 && c.actions[0] === 'update';
    return false;
  });

  const stable = run('aws', ['ecs', 'wait', 'services-stable', '--cluster', 'hrms-prod-cluster', '--services', 'api', 'worker', 'web', '--region', 'ap-south-1', '--no-cli-pager'], { timeout: 1500000 });
  if (stable.status !== 0) throw new Error('ecs wait services-stable failed/timed out — check ECS service events and circuit breaker');

  const svcs = awsJson(['ecs', 'describe-services', '--cluster', 'hrms-prod-cluster', '--services', 'api', 'worker', 'web']).services || [];
  const runtimeFacts = {};
  for (const s of svcs) {
    const td = awsJson(['ecs', 'describe-task-definition', '--task-definition', s.taskDefinition]).taskDefinition;
    const c0 = td.containerDefinitions[0];
    const em = Object.fromEntries((c0.environment || []).map((e) => [e.name, e.value]));
    runtimeFacts[s.serviceName] = {
      imageTag: c0.image.split(':').pop(), desired: s.desiredCount, running: s.runningCount, pending: s.pendingCount,
      apiPublicUrl: em.API_PUBLIC_URL, cognitoRedirectUri: em.COGNITO_REDIRECT_URI, pgPoolMax: em.PG_POOL_MAX, rateLimitPoolMax: em.RATE_LIMIT_POOL_MAX,
    };
  }
  console.log('RUNTIME_SERVICE_FACTS=' + JSON.stringify(runtimeFacts, null, 1));
  for (const name of ['api', 'worker', 'web']) {
    if (!runtimeFacts[name] || runtimeFacts[name].imageTag !== IMAGE_SHA || runtimeFacts[name].running !== runtimeFacts[name].desired || runtimeFacts[name].pending !== 0) {
      throw new Error(`service ${name} not stable on ${IMAGE_SHA}: ` + JSON.stringify(runtimeFacts[name]));
    }
  }
  if (runtimeFacts.api.cognitoRedirectUri !== `${RELEASE.canonicalOrigin}/v1/auth/callback`) throw new Error('running API COGNITO_REDIRECT_URI mismatch: ' + runtimeFacts.api.cognitoRedirectUri);

  const pools = awsJson(['cognito-idp', 'list-user-pools', '--max-results', '20']).UserPools || [];
  const pool = pools.find((p) => /hrms|prod/i.test(p.Name)) || pools[0];
  const clients = awsJson(['cognito-idp', 'list-user-pool-clients', '--user-pool-id', pool.Id, '--max-results', '20']).UserPoolClients || [];
  const client = awsJson(['cognito-idp', 'describe-user-pool-client', '--user-pool-id', pool.Id, '--client-id', clients[0].ClientId]).UserPoolClient;
  if (!(client.CallbackURLs || []).includes(`${RELEASE.canonicalOrigin}/v1/auth/callback`)) throw new Error('Cognito CallbackURLs mismatch');
  if (!(client.LogoutURLs || []).includes(`${RELEASE.canonicalOrigin}/`)) throw new Error('Cognito LogoutURLs mismatch');
  console.log('COGNITO_CALLBACKS_VERIFIED=true');

  const eBases = new Set([
    'aws_lb_listener.http_redirect', 'aws_lb_listener.http_forward', 'aws_lb_listener_rule.web_http',
    'aws_lb_listener_rule.cloudfront_api_paths', 'aws_lb_listener_rule.cloudfront_web', 'aws_cloudfront_distribution.app',
  ]);
  await targetedApply('E-port80-redirect-and-cloudfront-remove', [...eBases], (c) => {
    const base = c.address.replace(/\[\d+\]$/, '');
    return eBases.has(base) && c.actions.every((a) => a === 'create' || a === 'delete');
  });

  const ghAuth = run('gh', ['auth', 'status'], { timeout: 30000 });
  if (ghAuth.status === 0) {
    const b64 = Buffer.from(fs.readFileSync(TFVARS, 'utf8'), 'utf8').toString('base64');
    const s = run('gh', ['secret', 'set', 'TFVARS_PROD_B64'], { input: b64, timeout: 60000 });
    console.log(s.status === 0 ? 'TFVARS_PROD_B64_SYNCED=true' : 'WARN TFVARS_PROD_B64 sync failed — sync manually so future deploy-infra runs use the new domain config');
  } else {
    console.log('WARN gh CLI not authenticated — sync TFVARS_PROD_B64 manually later so GitHub deploy-infra workflow keeps domain settings');
  }

  const live = {};
  const home = await publicFetch(`https://${domain}/`);
  live.home = { status: home.status, hasBrand: home.text.toLowerCase().includes(RELEASE.brand), hasHsts: Boolean(home.headers.get('strict-transport-security')), title: (home.text.match(/<title>[^<]*<\/title>/) || [''])[0] };
  const hHttp = await publicFetch(`http://${domain}/`);
  live.httpRedirect = { status: hHttp.status, location: hHttp.headers.get('location') };
  const wwwR = await publicFetch(`https://www.${domain}/about`);
  live.wwwRedirect = { status: wwwR.status, location: wwwR.headers.get('location') };
  live.healthApex = (await publicFetch(`https://${domain}/health`)).status;
  live.healthApiSub = (await publicFetch(`https://api.${domain}/health`)).status;
  const sm = await publicFetch(`https://${domain}/sitemap.xml`);
  live.sitemapOk = sm.status === 200 && sm.text.includes(RELEASE.canonicalOrigin + '/') && !sm.text.includes('cloudfront.net');
  const ard = await publicFetch(`https://${domain}/.well-known/ard.json`);
  live.ardAnchored = ard.status === 200 && ard.text.includes(domain) && !ard.text.includes('d2fra7jilxrhj8.cloudfront.net');

  const dc = run('node', ['tools/deployed-check.mjs', '--host', domain], { cwd: REPO, timeout: 900000 });
  fs.writeFileSync(path.join(WORK_DIR, 'deployed-check-hrlance.log'), dc.stdout + '\n---STDERR---\n' + dc.stderr, 'utf8');
  const mCount = dc.stdout.match(/(\d+)\/(\d+) checks passed/);
  live.deployedCheck = { exitCode: dc.status, summary: mCount ? mCount[0] : 'no summary', tail: dc.stdout.slice(-600) };
  console.log('LIVE_CHECK_RESULTS=' + JSON.stringify(live, null, 1));

  const locClean = (l) => (l || '').replace(':443', '');
  const pass = Boolean(
    live.home.status === 200 && live.home.hasBrand && live.home.hasHsts &&
    live.httpRedirect.status === 301 && locClean(live.httpRedirect.location).startsWith(RELEASE.canonicalOrigin) &&
    live.wwwRedirect.status === 301 && locClean(live.wwwRedirect.location).startsWith(RELEASE.canonicalOrigin) &&
    live.healthApex === 200 && live.healthApiSub === 200 && live.sitemapOk && live.ardAnchored &&
    dc.status === 0 && mCount && mCount[1] === mCount[2]
  );
  const reportPath = path.join(WORK_DIR, 'hrlance-cutover-result.json');
  fs.writeFileSync(reportPath, JSON.stringify({ sha: IMAGE_SHA, pass, reportPath: backupPath, runtimeFacts, live }, null, 2), 'utf8');
  console.log('RESULT_FILE=' + reportPath);
  console.log('HRLANCE_CUTOVER_PASS=' + pass);
  process.exit(pass ? 0 : 1);
}

(APPLY ? applyCutover() : dryRun()).catch((e) => { console.error('CUTOVER_RUN_ERR ' + (e.stack || e.message)); process.exit(1); });
