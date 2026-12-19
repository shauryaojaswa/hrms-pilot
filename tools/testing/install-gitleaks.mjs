#!/usr/bin/env node
/**
 * Install the pinned gitleaks release into tools/testing/.bin/.
 *
 * Gitleaks is a Go binary, not an npm package, so there is nothing to
 * `npm install`. This script downloads the exact release the gate was
 * verified against and puts it where tools/testing/gitleaks-scan.mjs looks
 * for it.
 *
 * Usage:
 *   node tools/testing/install-gitleaks.mjs
 *   GITLEAKS_VERSION=v8.30.1 node tools/testing/install-gitleaks.mjs
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const binDir = join(here, '.bin');

const VERSION = process.env.GITLEAKS_VERSION ?? '8.30.1';
const platform = process.platform;
const arch = process.arch;

const target = (() => {
  if (platform === 'win32') return arch === 'arm64' ? 'windows_arm64' : 'windows_x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin_arm64' : 'darwin_x64';
  if (platform === 'linux') return arch === 'arm64' ? 'linux_arm64' : 'linux_x64';
  throw new Error(`gitleaks has no release for ${platform}/${arch}`);
})();

const extension = platform === 'win32' ? 'zip' : 'tar.gz';
const asset = `gitleaks_${VERSION}_${target}.${extension}`;
const url = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${asset}`;
const archive = join(binDir, asset);

mkdirSync(binDir, { recursive: true });

console.log(`downloading ${url}`);
const response = await fetch(url, { redirect: 'follow' });
if (!response.ok || !response.body) {
  console.error(`download failed: ${response.status} ${response.statusText}`);
  process.exit(1);
}
await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));

if (platform === 'win32') {
  const result = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Path '${archive}' -DestinationPath '${binDir}' -Force`,
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    console.error(`could not unpack ${archive}: ${result.stderr ?? ''}`);
    process.exit(1);
  }
} else {
  const result = spawnSync('tar', ['-xzf', archive, '-C', binDir], { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`could not unpack ${archive}: ${result.stderr ?? ''}`);
    process.exit(1);
  }
}

rmSync(archive, { force: true });

const binary = join(binDir, platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
if (!existsSync(binary)) {
  console.error(`the archive did not contain a gitleaks binary at ${binary}`);
  process.exit(1);
}
if (platform !== 'win32') chmodSync(binary, 0o755);

const version = spawnSync(binary, ['version'], { encoding: 'utf8' });
console.log(`installed gitleaks ${String(version.stdout ?? '').trim()} -> ${binary}`);
console.log(`run the gate with: npm run lint:secrets`);
