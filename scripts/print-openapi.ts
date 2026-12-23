// Prints the server's OpenAPI document (the REST contract) without starting the server.
// npm run --silent openapi > docs/openapi.json
// With --check, compares it with that file instead.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildApp, VERSION } from '../src/app.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import { PackageStore } from '../src/extensions/packages.ts';
import { loadConfig } from '../src/config/config.ts';
import { Database } from '../src/database/db.ts';
import { migrate } from '../src/database/migrations.ts';

const config = loadConfig({
  CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  TLS_MODE: 'off',
  LOG_LEVEL: 'silent',
});
const db = new Database(':memory:');
migrate(db);
const host = new ExtensionHost({ db, packages: new PackageStore(config.dataDir), version: VERSION });
const { app } = await buildApp({ config, db, host });
await app.ready();
const document = JSON.stringify(app.swagger(), null, 2) + '\n';
if (process.argv.includes('--check')) {
  // Windows checkouts can have CRLF line endings.
  const saved = readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  if (saved !== document) {
    console.error('docs/openapi.json is out of date. Run: npm run --silent openapi > docs/openapi.json');
    process.exitCode = 1;
  }
} else {
  process.stdout.write(document);
}
await app.close();
db.close();
