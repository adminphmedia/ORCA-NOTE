import { db, sql } from './db.ts';
import { startWorker } from './worker/index.ts';

// The API applies migrations; wait until the schema is there.
for (;;) {
  const ready = await db.one(sql`select to_regclass('public.instance') is not null as ok`).catch(() => undefined);
  if (ready?.ok) break;
  await new Promise((r) => setTimeout(r, 2000));
}
const stop = await startWorker();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void stop().then(() => process.exit(0)));
