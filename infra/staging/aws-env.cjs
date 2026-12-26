/**
 * Loads fresh temporary AWS credentials from `aws configure export-credentials`
 * into an in-memory env object for child processes (Terraform, AWS CLI).
 * Never writes credentials to disk or stdout. Never prints secret values.
 */
const { spawnSync } = require('node:child_process');

const AWS_EXE = process.env.AWS_EXE || 'C:/Users/ojaswa/AppData/Local/Programs/Amazon/AWSCLIV2/aws.exe';

function getAwsEnv() {
  // AWS CLI resolves login_session cached credentials itself from ~/.aws when
  // AWS_PROFILE is default — verify directly with sts first.
  const baseEnv = { ...process.env, AWS_DEFAULT_REGION: 'ap-south-1', AWS_REGION: 'ap-south-1' };
  delete baseEnv.AWS_PROFILE;
  const direct = spawnSync(AWS_EXE, ['sts', 'get-caller-identity', '--output', 'json'], {
    encoding: 'utf8', timeout: 30000, env: baseEnv,
  });
  if (direct.status === 0) {
    const acct = JSON.parse(direct.stdout).Account;
    if (acct !== '932432120879') throw new Error('unexpected AWS account ' + acct + ' — refusing to continue');
    return baseEnv;
  }

  // Fallback: export temporary credentials via `aws configure export-credentials --format env`
  const rj = spawnSync(AWS_EXE, ['configure', 'export-credentials', '--format', 'env'], {
    encoding: 'utf8',
    timeout: 60000,
    env: baseEnv,
  });
  if (rj.status !== 0) {
    throw new Error('AWS credentials unavailable — run `aws login` and complete browser sign-in first. (' + (rj.stderr || '').trim().slice(0, 200) + ')');
  }
  for (const line of rj.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:export\s+)?(AWS_[A-Z_]+)=(.*)$/);
    if (m && ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN'].includes(m[1])) {
      baseEnv[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  if (!baseEnv.AWS_ACCESS_KEY_ID || !baseEnv.AWS_SECRET_ACCESS_KEY) {
    throw new Error('could not parse exported AWS credentials from export-credentials --format env');
  }
  const id = spawnSync(AWS_EXE, ['sts', 'get-caller-identity', '--output', 'json'], {
    encoding: 'utf8', timeout: 30000, env: baseEnv,
  });
  if (id.status !== 0 || JSON.parse(id.stdout).Account !== '932432120879') {
    throw new Error('exported AWS credentials failed sts check');
  }
  return baseEnv;
}

module.exports = { getAwsEnv, AWS_EXE };
