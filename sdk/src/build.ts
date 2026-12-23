import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { packPackage, readPackage } from './archive.ts';
import { PROTOCOL } from './protocol.ts';

export interface BuildOptions {
  /** Folder with manifest.json, src/index.ts (or .js) and an optional resources folder. */
  source: string;
  /** Folder for the finished `.sphynx` file. */
  out: string;
  alias?: Record<string, string>;
}

/** Bundle one extension into one file. The result needs no install step on the server. */
export async function buildExtension({ source, out, alias }: BuildOptions) {
  const { build } = await import('esbuild');
  const files = new Map([['manifest.json', readFileSync(path.join(source, 'manifest.json'))]]);
  const entry = ['src/index.ts', 'src/index.js', 'src/index.mjs', 'index.js', 'index.mjs'].map(f => path.join(source, f))
    .find(f => statSync(f, { throwIfNoEntry: false }));
  if (!entry) throw Error('No src/index.ts or index.js in ' + source);
  const result = await build({
    entryPoints: [path.resolve(entry)], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node26',
    absWorkingDir: path.resolve(source), legalComments: 'inline', logLevel: 'warning', charset: 'utf8',
    // CommonJS dependencies may call require() for Node's own modules.
    banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
    ...(alias && { alias }),
  });
  files.set('extension.mjs', Buffer.from(result.outputFiles[0]!.contents));
  const resources = path.join(source, 'resources');
  if (statSync(resources, { throwIfNoEntry: false })?.isDirectory())
    for (const item of readdirSync(resources, { recursive: true, withFileTypes: true }))
      if (item.isFile()) {
        const full = path.join(item.parentPath, item.name);
        files.set(path.relative(source, full).split(path.sep).join('/'), readFileSync(full));
      }
  const archive = packPackage(files);
  // Read it back with the same checks the server runs.
  const { manifest, digest } = readPackage(archive);
  if (alias?.['@sphynx/extension-sdk'] && manifest.protocol !== PROTOCOL)
    throw Error(`This SDK builds protocol ${PROTOCOL} extensions. Update your code and manifest before rebuilding.`);
  mkdirSync(out, { recursive: true });
  const file = path.join(out, manifest.id + '.sphynx');
  writeFileSync(file, archive);
  return { file, manifest, digest, bytes: archive.length };
}
