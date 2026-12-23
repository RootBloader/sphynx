import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readPackage, type Package } from '../sdk/src/archive.ts';
import { buildExtension } from '../sdk/src/build.ts';

// `npm ci` builds the extensions every server comes with. `--examples` builds the ones in
// extension_examples, whose finished files are committed so nobody needs Node to install them.
// Names after it build only those. `--check` writes nothing and fails when a file is out of date.
const { values: { examples, check }, positionals: names } = parseArgs({
  allowPositionals: true, options: { examples: { type: 'boolean' }, check: { type: 'boolean' } },
});
const root = path.resolve(import.meta.dirname, examples ? '../extension_examples' : '../extensions');
const all = readdirSync(root).sort().filter(name => existsSync(path.join(root, name, 'manifest.json')));
const unknown = names.filter(name => !all.includes(name));
if (unknown.length) {
  console.error(`No extension named ${unknown.join(', ')}. Choose from ${all.join(', ')}.`);
  process.exit(1);
}
const finished = examples ? root : path.join(root, 'dist');
const out = check ? mkdtempSync(path.join(tmpdir(), 'sphynx-extensions-')) : finished;
// A full build also clears files of extensions that were removed.
if (!examples && !check && !names.length) rmSync(out, { recursive: true, force: true });

// Compression can differ between Node versions, so compare what is inside.
const read = (file: string): Package | undefined => existsSync(file) ? readPackage(readFileSync(file)) : undefined;
const stale: string[] = [];
try {
  for (const name of names.length ? all.filter(n => names.includes(n)) : all) {
    const source = path.join(root, name);
    const { id } = JSON.parse(readFileSync(path.join(source, 'manifest.json'), 'utf8')) as { id: string };
    if (id !== name) throw Error(`${name} has the ID ${id}`);
    const before = read(path.join(finished, name + '.sphynx'));
    const result = await buildExtension({ source, out });
    const { version } = result.manifest;
    const changed = !before || !isDeepStrictEqual(before.files, readPackage(readFileSync(result.file)).files);
    const sameVersion = changed && before?.manifest.version === version;
    if (!check) {
      console.log(`${path.relative(root, result.file)}  ${version}  ${Math.ceil(result.bytes / 1024)} KB`);
      if (examples && sameVersion) console.warn(`  Its contents changed but it is still ${version}. Raise the version before you commit it.`);
    } else if (changed) stale.push(`${name}.sphynx is out of date. ${sameVersion ? `Raise its version from ${version}, then run` : 'Run'} npm run examples -- ${name}`);
  }
} finally {
  if (check) rmSync(out, { recursive: true, force: true });
}
if (stale.length) {
  console.error(stale.join('\n') + '\nShared code in src or sdk is built into each file, so a change there counts too.');
  process.exitCode = 1;
}
