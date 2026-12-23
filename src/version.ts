import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);

export const VERSION = readFileSync(new URL('SPHYNX_VERSION', root), 'utf8').trim();

/** Docker builds supply SPHYNX_BUILD. A full checkout counts commits from the build baseline. */
export function buildNumber(folder = root, passedIn = process.env.SPHYNX_BUILD): string {
  if (passedIn) return passedIn;
  // Without this check, Git would count the commits of a repository around a plain copy.
  if (!existsSync(new URL('.git', folder))) return '';
  try {
    const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true,
    }).trim();
    return String(Number(count) + Number(readFileSync(new URL('SPHYNX_BUILD_BASE', folder), 'utf8')));
  } catch {
    return '';
  }
}

/** What the dashboard shows, such as 0.4.0.57, or 0.4.0 when the build number isn't known. */
export const FULL_VERSION = [VERSION, buildNumber()].filter(Boolean).join('.');
