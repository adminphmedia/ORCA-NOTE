import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// The description does not depend on the environment; placeholders satisfy the configuration check.
process.env.APP_KEY ??= 'x'.repeat(32);
process.env.DATABASE_URL ??= 'postgres://localhost/none';
process.env.PUBLIC_URL ??= 'http://localhost:8080';
process.env.ORCA_OPENAPI_ONLY = '1';
const { buildApp } = await import('./app.ts');
const app = await buildApp({ logger: false });
await app.ready();
const target = process.argv[2] ?? 'docs/openapi.json';
await mkdir(dirname(target), { recursive: true });
await writeFile(target, `${JSON.stringify(app.swagger(), null, 2)}\n`);
process.exit(0);
