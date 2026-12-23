import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildNumber } from '../src/version.ts';

test('the build number includes the baseline and is empty without Git history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sphynx-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const url = (path: string) => pathToFileURL(path + '/');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
  const copy = join(dir, 'copy');
  mkdirSync(copy);

  assert.equal(buildNumber(url(dir), ''), '');
  writeFileSync(join(dir, 'SPHYNX_BUILD_BASE'), '6\n');
  git('init');
  assert.equal(buildNumber(url(dir), ''), '', 'a repository without commits');
  git('commit', '--allow-empty', '-m', 'One');
  assert.equal(buildNumber(url(dir), ''), '7');
  git('commit', '--allow-empty', '-m', 'Two');
  assert.equal(buildNumber(url(dir), ''), '8');
  assert.equal(buildNumber(url(copy), ''), '', 'a plain copy inside another repository');
  assert.equal(buildNumber(url(dir), '57'), '57');
});
