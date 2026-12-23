#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readPackage } from './archive.ts';
import { buildExtension } from './build.ts';

const usage = `sphynx-extension build [FOLDER] [--out FOLDER]   Build a .sphynx package
sphynx-extension check FILE                        Validate a finished package`;

// Extensions are built with the SDK this command belongs to, wherever their folder is.
const sdk = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './index.ts' : './index.mjs', import.meta.url));
const { positionals: [command, target], values } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
try {
  if (command === 'build') {
    const { file, manifest, bytes, digest } = await buildExtension({ source: target ?? '.', out: values.out ?? 'dist', alias: { '@sphynx/extension-sdk': sdk } });
    console.log(`${file}  ${manifest.name} ${manifest.version}  ${Math.ceil(bytes / 1024)} KB\nSHA-256 ${digest}`);
  } else if (command === 'check' && target) {
    const { manifest, files, digest } = readPackage(readFileSync(target));
    console.log(`${manifest.name} ${manifest.version} is valid (${files.size} files).\nSHA-256 ${digest}`);
  } else console.log(usage);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
