import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { config } from './config.ts';

pg.types.setTypeParser(20, (v) => Number(v)); // bigint: sizes and revisions stay well below 2^53
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString());

export class Sql {
  readonly parts: readonly string[];
  readonly values: readonly unknown[];
  constructor(parts: readonly string[], values: readonly unknown[]) {
    this.parts = parts;
    this.values = values;
  }
}

/** Tagged template: every interpolated value becomes a bind parameter, nested fragments are spliced in. */
export function sql(strings: TemplateStringsArray, ...args: unknown[]): Sql {
  const parts: string[] = [strings[0]!];
  const values: unknown[] = [];
  args.forEach((arg, i) => {
    const next = strings[i + 1]!;
    if (arg instanceof Sql) {
      parts[parts.length - 1] += arg.parts[0]!;
      for (let j = 0; j < arg.values.length; j++) {
        values.push(arg.values[j]);
        parts.push(arg.parts[j + 1]!);
      }
      parts[parts.length - 1] += next;
    } else {
      values.push(arg);
      parts.push(next);
    }
  });
  return new Sql(parts, values);
}

/** Trusted SQL text only. Never pass user input. */
export const raw = (text: string) => new Sql([text], []);
export const empty = raw('');
export function join(items: Sql[], separator: string): Sql {
  return items.reduce((acc, item, i) => (i === 0 ? item : sql`${acc}${raw(separator)}${item}`), empty);
}

export type Row = Record<string, any>;

export interface Db {
  query<T extends Row = Row>(q: Sql): Promise<T[]>;
  one<T extends Row = Row>(q: Sql): Promise<T | undefined>;
  run(q: Sql): Promise<number>;
}

function wrap(client: { query: (text: string, values: unknown[]) => Promise<pg.QueryResult> }): Db {
  const exec = (q: Sql) =>
    client.query(q.parts.reduce((acc, p, i) => (i === 0 ? p : `${acc}$${i}${p}`), ''), [...q.values]);
  return {
    query: async (q) => (await exec(q)).rows,
    one: async (q) => (await exec(q)).rows[0],
    run: async (q) => (await exec(q)).rowCount ?? 0,
  };
}

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
pool.on('error', (err) => console.error('Chyba nečinného spojení s databází', err.message));
export const db: Db = wrap(pool);

export interface Tx extends Db {
  /** Runs after a successful commit. */
  after(fn: () => void): void;
  /** Runs as the last statements before commit; used to keep the journal lock short. */
  beforeCommit(fn: () => Promise<void>): void;
}

export async function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const hooks: (() => void)[] = [];
  const last: (() => Promise<void>)[] = [];
  let broken: Error | undefined;
  try {
    await client.query('begin');
    const result = await fn({ ...wrap(client), after: (h) => void hooks.push(h), beforeCommit: (h) => void last.push(h) });
    for (const h of last) await h();
    await client.query('commit');
    hooks.forEach((h) => h());
    return result;
  } catch (err) {
    await client.query('rollback').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

export const json = (v: unknown) => JSON.stringify(v);

export async function migrate(): Promise<void> {
  const dir = new URL('../migrations/', import.meta.url);
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(727001)');
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await client.query('begin');
      try {
        await client.query(await readFile(new URL(name, dir), 'utf8'));
        await client.query('insert into schema_migrations (name) values ($1)', [name]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw new Error(`Migrace ${name} selhala: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
}
