/**
 * Verifies the real API entrypoint (src/main.ts) emits baseline security headers
 * on both 200 and 401 responses (HSTS, nosniff, no-store) and suppresses
 * x-powered-by, and that web next.config.mjs disables poweredByHeader.
 * Synthetic/local loopback only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(testDir, '..');
const repoRoot = path.resolve(apiDir, '..', '..');
const tsxCli = fs.existsSync(path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'))
  ? path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs')
  : path.join(apiDir, 'node_modules/tsx/dist/cli.mjs');

let child: ChildProcess | null = null;
let base = '';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const stderrTail: string[] = [];
  child = spawn(process.execPath, [tsxCli, '--tsconfig', path.join(apiDir, 'tsconfig.json'), 'src/main.ts'], {
    cwd: apiDir,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      AUTH_MODE: 'dev',
      PORT: String(port),
      PG_POOL_MAX: process.env.PG_POOL_MAX || '4',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => {
    stderrTail.push(String(d));
    if (stderrTail.length > 20) stderrTail.shift();
  });

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('main.ts exited early code=' + child.exitCode + ': ' + stderrTail.join(' ').slice(-500));
    }
    try {
      const r = await fetch(base + '/health', { signal: AbortSignal.timeout(1500) });
      if (r.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('main.ts did not become ready: ' + stderrTail.join(' ').slice(-500));
}, 60_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const p = child;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(); }, 4000);
      p.once('exit', () => { clearTimeout(t); resolve(); });
      try { p.kill('SIGKILL'); } catch {}
    });
  }
}, 15_000);

describe('API and web security headers', () => {
  it('API main.ts sets HSTS, nosniff, no-store on 200 and 401 responses and hides x-powered-by', async () => {
    for (const pathName of ['/health', '/v1/employees']) {
      const res = await fetch(base + pathName, { signal: AbortSignal.timeout(5000) });
      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(res.headers.get('x-powered-by')).toBeNull();
      await res.arrayBuffer();
    }
  });

  it('web next.config.mjs sets poweredByHeader: false and keeps baseline security headers', () => {
    const cfg = fs.readFileSync(path.resolve(repoRoot, 'apps/web/next.config.mjs'), 'utf8');
    expect(cfg).toMatch(/poweredByHeader:\s*false/);
    expect(cfg).toContain('Strict-Transport-Security');
    expect(cfg).toContain('X-Content-Type-Options');
  });
});
