import { buildApp } from './app.ts';
import { config } from './config.ts';
import { migrate, pool } from './db.ts';
import { prepareStorage } from './storage.ts';

await migrate();
await prepareStorage();
const app = await buildApp();
await app.listen({ host: config.host, port: config.port });
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(1), 15_000).unref();
    void app.close().then(() => pool.end()).then(() => process.exit(0));
  });
}
