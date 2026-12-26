import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { App } from '../src/app.ts';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@127.0.0.1:55432/postgres';
export const ORIGIN = 'http://localhost:8080';

export interface Ctx { app: App; close: () => Promise<void>; admin: User; adminTotp: { secret: string }; dir: string; m: Mods }
export interface User { cookie: string; id: string; email: string; ws: string; secret: string; call: Call }
export type Res = { status: number; body: any; headers: Record<string, any>; raw: Buffer };
export type Call = (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<Res>;
interface Mods { db: typeof import('../src/db.ts'); crypto: typeof import('../src/lib/crypto.ts'); worker: typeof import('../src/worker/index.ts') }

export async function start(): Promise<Ctx> {
  const name = `t_${randomBytes(6).toString('hex')}`;
  const root = new pg.Client({ connectionString: ADMIN_URL });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const dir = await mkdtemp(join(tmpdir(), 'orca-'));
  Object.assign(process.env, { DATABASE_URL: url.href, APP_KEY: 'k'.repeat(40), SETUP_TOKEN: 'setup', PUBLIC_URL: ORIGIN, DATA_DIR: join(dir, 'data'), BACKUP_DIR: join(dir, 'backup'), CONTROL_DIR: join(dir, 'control'), WEBHOOK_PRIVATE_HOSTS: '127.0.0.1', LOG_LEVEL: 'error' });
  const m: Mods = { db: await import('../src/db.ts'), crypto: await import('../src/lib/crypto.ts'), worker: await import('../src/worker/index.ts') };
  await mkdir(join(dir, 'control/in'), { recursive: true });
  await mkdir(join(dir, 'control/out'), { recursive: true });
  await m.db.migrate();
  await (await import('../src/storage.ts')).prepareStorage();
  const app = await (await import('../src/app.ts')).buildApp();
  await app.ready();
  const ctx = { app, m, dir } as Ctx;
  ctx.close = async () => { await app.close(); await m.db.pool.end(); await rm(dir, { recursive: true, force: true }); };
  const login = (await caller(app)('POST', '/setup', { setup_token: 'setup', email: 'admin@example.com', display_name: 'Správce', password: 'dlouhe-heslo-1' }));
  ctx.admin = await finish(ctx, login, 'admin@example.com');
  return ctx;
}

export function caller(app: App, cookie = '', extra: Record<string, string> = {}): Call {
  return async (method, url, body, headers = {}) => {
    const r = await app.inject({
      method: method as 'GET', url: url.startsWith('/api') ? url : `/api/v1${url}`,
      headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...extra, ...headers },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    return { status: r.statusCode, body: String(r.headers['content-type']).includes('json') ? r.json() : r.body, headers: r.headers, raw: r.rawPayload };
  };
}

const jar = (res: Res, name: string) => ([res.headers['set-cookie']].flat() as string[]).find((c) => c?.startsWith(`${name}=`))?.split(';')[0] ?? '';

/** Turns on the second factor after the first login step. */
export async function finish(ctx: Ctx, login: Res, email: string): Promise<User> {
  if (login.body.status !== 'mfa_setup_required') throw new Error(JSON.stringify(login.body));
  const c = caller(ctx.app, jar(login, 'orca_login'));
  const setup = await c('POST', '/auth/mfa/setup', {});
  const { totpAt, currentStep } = ctx.m.crypto;
  const done = await c('POST', '/auth/mfa/enable', { code: totpAt(setup.body.secret, currentStep()) });
  if (done.status !== 200) throw new Error(JSON.stringify(done.body));
  const cookie = jar(done, 'orca_session');
  const call = caller(ctx.app, cookie);
  const me = (await call('GET', '/me')).body;
  return { cookie, call, email, id: me.id, ws: me.personal_workspace_id, secret: setup.body.secret };
}

export async function addUser(ctx: Ctx, email: string, role = 'user'): Promise<User> {
  const inv = await ctx.admin.call('POST', '/admin/invites', { email, role });
  const token = inv.body.url.split('/').at(-1);
  return finish(ctx, await caller(ctx.app)('POST', '/auth/accept-invite', { token, display_name: email.split('@')[0], password: 'dlouhe-heslo-2' }), email);
}

export const doc = (...paragraphs: string[]) => ({ type: 'doc', content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) });

export async function uploadFile(u: User, name: string, data: Buffer | string, query = ''): Promise<Res> {
  const b = 'xBOUNDx';
  const body = Buffer.concat([Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`), Buffer.from(data), Buffer.from(`\r\n--${b}--\r\n`)]);
  return u.call('POST', `/files${query}`, body, { 'content-type': `multipart/form-data; boundary=${b}` });
}
