import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

// Builds the package extension authors install: JavaScript, types and the `sphynx-extension` command.
const server = path.resolve(import.meta.dirname, '..');
const dist = path.join(server, 'sdk/dist');
rmSync(dist, { recursive: true, force: true });
await build({
  entryPoints: ['index', 'testing', 'cli'].map(name => path.join(server, 'sdk/src', name + '.ts')),
  outdir: dist, outExtension: { '.js': '.mjs' }, bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node26', external: ['esbuild'],
});
chmodSync(path.join(dist, 'cli.mjs'), 0o755);
copyFileSync(path.join(server, 'LICENSE'), path.join(dist, 'LICENSE'));
execFileSync(process.execPath, [path.join(server, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.sdk.json'], { cwd: server, stdio: 'inherit' });
console.log('sdk/dist is ready. Run `npm pack ./sdk` to create an installable file.');
