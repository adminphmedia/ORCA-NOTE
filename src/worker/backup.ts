import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmod, cp, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { config } from '../config.ts';
import { db, json, sql, type Row } from '../db.ts';
import { decrypt, encrypt } from '../lib/crypto.ts';
import { notifyAdmins } from './notify.ts';

const exec = promisify(execFile);
const PG_BIN = process.env.PG_BIN ?? '/usr/lib/postgresql/18/bin';
const KEEP_BASES = 2;
const dirs = { wal: join(config.backupDir, 'wal'), base: join(config.backupDir, 'base'), stage: join(config.backupDir, 'stage'), cache: join(config.backupDir, 'cache'), keys: join(config.backupDir, 'keys') };
const blobs = join(config.dataDir, 'blobs');
/** Server settings (.env) mounted by docker compose; without APP_KEY a restored database could not be read in full. */
const CONFIG_DIR = process.env.BACKUP_CONFIG_DIR ?? '/config';

export interface TargetSecrets { username?: string; password?: string; private_key?: string; known_host?: string; host?: string; port?: number }
export interface Target { id: string; kind: 'rest' | 'sftp' | 'folder'; repository: string; secrets: TargetSecrets }

const toTarget = (r: Row): Target => ({ id: r.id, kind: r.kind, repository: r.repository, secrets: JSON.parse(decrypt(r.secrets_enc)) });

function backupPassword(): string {
  const p = process.env.BACKUP_PASSWORD;
  if (!p) throw new Error('Chybí BACKUP_PASSWORD, bez něj se zálohy nešifrují ani nečtou.');
  return p;
}

async function resticSetup(t: Target): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  await mkdir(dirs.cache, { recursive: true });
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dirs.cache, TMPDIR: join(config.dataDir, 'tmp'), RESTIC_CACHE_DIR: dirs.cache, RESTIC_REPOSITORY: t.repository, RESTIC_PASSWORD: backupPassword(), GOMAXPROCS: '2' };
  const args = ['--retry-lock', '5m'];
  if (t.kind === 'rest') Object.assign(env, { RESTIC_REST_USERNAME: t.secrets.username ?? '', RESTIC_REST_PASSWORD: t.secrets.password ?? '' });
  if (t.kind === 'sftp') {
    await mkdir(dirs.keys, { recursive: true, mode: 0o700 });
    const key = join(dirs.keys, `${t.id}.key`);
    const hosts = join(dirs.keys, `${t.id}.hosts`);
    await writeFile(key, t.secrets.private_key!, { mode: 0o600 });
    await writeFile(hosts, t.secrets.known_host ?? '', { mode: 0o600 });
    // The first connection stores the NAS identity, later ones refuse a different machine.
    args.push('-o', `sftp.args=-i ${key} -p ${t.secrets.port ?? 22} -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -o UserKnownHostsFile=${hosts} -o StrictHostKeyChecking=${t.secrets.known_host ? 'yes' : 'accept-new'}`);
  }
  return { args, env };
}

class ResticError extends Error {
  readonly exit: number;
  constructor(message: string, exit: number) { super(message); this.exit = exit; }
}

async function restic(t: Target, args: string[], timeoutMs = 12 * 3600_000): Promise<string> {
  const s = await resticSetup(t);
  try {
    await mkdir(join(config.dataDir, 'tmp'), { recursive: true });
    const { stdout } = await exec('nice', ['-n', '10', 'restic', ...s.args, ...args], { env: s.env, timeout: timeoutMs, maxBuffer: 1024 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { code?: number; stderr?: string; message: string };
    // With --json restic ends with one JSON line, otherwise with plain text.
    const lines = (e.stderr || e.message).replace(/:\/\/[^@/\s]+@/g, '://***@').trim().split('\n');
    const last = /^\{.*"message":/.test(lines.at(-1)!) ? String((JSON.parse(lines.at(-1)!) as Row).message) : lines.slice(-3).join(' ');
    const text = last.replace(/\n[\s\S]*/, '').slice(0, 600);
    throw new ResticError(text, typeof e.code === 'number' ? e.code : -1);
  } finally {
    if (t.kind === 'sftp') {
      const seen = await readFile(join(dirs.keys, `${t.id}.hosts`), 'utf8').catch(() => '');
      if (seen && !t.secrets.known_host) {
        t.secrets.known_host = seen;
        await db.run(sql`update backup_targets set secrets_enc = ${encrypt(JSON.stringify(t.secrets))} where id = ${t.id}`).catch(() => {});
      }
      await rm(join(dirs.keys, `${t.id}.key`), { force: true });
    }
  }
}

// One heavy backup step at a time; each target reports on its own.
let chain: Promise<unknown> = Promise.resolve();
const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
};

async function record(targetId: string | null, kind: string, fn: () => Promise<Row>): Promise<Row> {
  const run = (await db.one(sql`insert into backup_runs (target_id, kind) values (${targetId}, ${kind}) returning id`))!;
  try {
    const detail = await fn();
    await db.run(sql`update backup_runs set status = 'succeeded', finished_at = now(), detail = ${json(detail)}::jsonb where id = ${run.id}`);
    return detail;
  } catch (err) {
    await db.run(sql`update backup_runs set status = 'failed', finished_at = now(), error = ${(err as Error).message.slice(0, 1000)} where id = ${run.id}`);
    throw err;
  }
}

/** Checks the connection and creates the encrypted repository on first use. */
export async function testTarget(id: string): Promise<void> {
  const row = await db.one(sql`select * from backup_targets where id = ${id}`);
  if (!row) return;
  const t = toTarget(row);
  try {
    try {
      await restic(t, ['cat', 'config'], 60_000);
    } catch (err) {
      if (!(err instanceof ResticError) || err.exit !== 10) throw err;
      await restic(t, ['init'], 120_000);
    }
    await db.run(sql`update backup_targets set connection = 'ok', last_seen_at = now(), last_error = null where id = ${id}`);
  } catch (err) {
    await markFailure(id, err as Error);
  }
}

async function markFailure(id: string, err: Error): Promise<void> {
  const auth = (err instanceof ResticError && err.exit === 12) || /unauthori[sz]ed|\b401\b|\b403\b|permission denied|wrong password/i.test(err.message);
  await db.run(sql`update backup_targets set connection = ${auth ? 'auth_failed' : 'unreachable'}, last_error = ${err.message.slice(0, 1000)} where id = ${id}`);
}

export const walName = (timeline: number, lsn: string): string => {
  const [hi, lo] = lsn.split('/').map((p) => parseInt(p, 16)) as [number, number];
  return [timeline, hi, lo >>> 24].map((n) => n.toString(16).toUpperCase().padStart(8, '0')).join('');
};

export const hasBase = async (): Promise<boolean> => (await readdir(dirs.base).catch(() => [] as string[])).some((n) => /^\d{4}-/.test(n));

/** Full physical copy of the database; the archived journal then replays any later minute on top of it. */
export function baseBackup(): Promise<Row> {
  return exclusive(() => record(null, 'full', async () => {
    await mkdir(dirs.base, { recursive: true });
    const tmp = join(dirs.base, 'incomplete');
    await rm(tmp, { recursive: true, force: true });
    const url = new URL(config.databaseUrl);
    await exec(`${PG_BIN}/pg_basebackup`, ['-h', url.hostname, '-p', url.port || '5432', '-U', decodeURIComponent(url.username), '-w', '-D', tmp, '-Ft', '-Xstream', '-c', 'fast', '-l', 'orca-note'],
      { env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(url.password) }, timeout: 6 * 3600_000 });
    const name = new Date().toISOString().replace(/[:.]/g, '-');
    await rename(tmp, join(dirs.base, name));
    const all = (await readdir(dirs.base)).filter((n) => /^\d{4}-/.test(n)).sort();
    for (const old of all.slice(0, -KEEP_BASES)) await rm(join(dirs.base, old), { recursive: true, force: true });
    const oldest = all.slice(-KEEP_BASES)[0]!;
    const range = JSON.parse(await readFile(join(dirs.base, oldest, 'backup_manifest'), 'utf8'))['WAL-Ranges'][0];
    await exec(`${PG_BIN}/pg_archivecleanup`, ['-x', '.gz', dirs.wal, walName(range.Timeline, range['Start-LSN'])]);
    return { size_bytes: (await stat(join(dirs.base, name, 'base.tar'))).size, name };
  }));
}

async function hardlinkTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const e of await readdir(from, { withFileTypes: true })) {
    if (e.name === 'incomplete' || e.name.endsWith('.tmp')) continue;
    if (e.isDirectory()) await hardlinkTree(join(from, e.name), join(to, e.name));
    // An archived journal file belongs to PostgreSQL; where linking is refused, copy it.
    else await link(join(from, e.name), join(to, e.name)).catch(() => cp(join(from, e.name), join(to, e.name)));
  }
}

/**
 * Sends everything new to one NAS. Database files are frozen first and attachments read afterwards,
 * so every attachment mentioned in the copied database is in the same snapshot.
 */
async function push(t: Target, row: Row): Promise<void> {
  const bases = (await readdir(dirs.base).catch(() => [] as string[])).filter((n) => /^\d{4}-/.test(n));
  if (!bases.length) throw new Error('Ještě neexistuje úplná záloha databáze.');
  await rm(dirs.stage, { recursive: true, force: true });
  await hardlinkTree(dirs.base, join(dirs.stage, 'base'));
  await hardlinkTree(dirs.wal, join(dirs.stage, 'wal'));
  const newest = bases.sort().at(-1)!;
  const started = new Date();
  const backup = () => restic(t, ['backup', '--json', '--quiet', '--host', 'orca-note', '--tag', 'orca-note', dirs.stage, blobs, CONFIG_DIR]);
  const out = await backup().catch(async (err: Error) => {
    // The NAS was off when it was added. A repository that disappeared later is never silently replaced by an empty one.
    if (!(err instanceof ResticError) || err.exit !== 10 || row.last_success_at) throw err;
    await restic(t, ['init'], 120_000);
    return backup();
  });
  await rm(dirs.stage, { recursive: true, force: true });
  const summary = out.trim().split('\n').map((l) => JSON.parse(l) as Row).find((l) => l.message_type === 'summary') ?? {};
  await db.run(sql`update backup_targets set connection = 'ok', last_seen_at = now(), last_error = null, alerted_at = null, last_success_at = ${started.toISOString()}, last_full_at = ${newest.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z')} where id = ${t.id}`);
  // Quiet pushes every few minutes would bury the history, so only those that sent data are listed.
  if ((summary.data_added ?? 0) > 0) {
    await db.run(sql`insert into backup_runs (target_id, kind, status, started_at, finished_at, detail) values (${row.id}, 'changes', 'succeeded', ${started.toISOString()}, now(), ${json({ size_bytes: summary.data_added_packed ?? summary.data_added, snapshot: summary.snapshot_id, files: summary.files_new })}::jsonb)`);
  }
}

export async function pushAll(onlyId?: string): Promise<void> {
  await db.run(sql`select pg_switch_wal()`).catch(() => {});
  await new Promise((r) => setTimeout(r, 3000)); // the archiver needs a moment to store the closed journal file
  const rows = await db.query(sql`select * from backup_targets where enabled and (${onlyId ?? null}::uuid is null or id = ${onlyId ?? null}) order by created_at`);
  for (const row of rows) {
    await exclusive(async () => {
      try {
        await push(toTarget(row), row);
      } catch (err) {
        const e = err as Error;
        await markFailure(row.id, e);
        // One failed row per outage, not one every five minutes.
        const last = await db.one(sql`select status from backup_runs where target_id = ${row.id} and kind = 'changes' order by started_at desc limit 1`);
        if (last?.status !== 'failed') await db.run(sql`insert into backup_runs (target_id, kind, status, finished_at, error) values (${row.id}, 'changes', 'failed', now(), ${e.message.slice(0, 1000)})`);
      }
    });
  }
}

export async function alertStale(): Promise<void> {
  const stale = await db.query(sql`update backup_targets set alerted_at = now() where enabled and coalesce(last_success_at, created_at) < now() - interval '1 hour' and (alerted_at is null or alerted_at < now() - interval '1 day') returning *`);
  for (const t of stale) await notifyAdmins('backup', `Záloha na ${t.name} neběží`, `Poslední úspěšná záloha: ${t.last_success_at ? new Date(t.last_success_at).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' }) : 'zatím žádná'}. ${t.last_error ?? ''}`);
}

export async function checkRepository(id: string): Promise<void> {
  const row = await db.one(sql`select * from backup_targets where id = ${id}`);
  if (!row) return;
  await exclusive(() => record(id, 'check', async () => {
    // Reads back a different slice of the stored data every week.
    const slice = (Math.floor(Date.now() / (7 * 86_400_000)) % 20) + 1;
    await restic(toTarget(row), ['check', '--read-data-subset', `${slice}/20`]);
    return { slice: `${slice}/20` };
  })).catch((err: Error) => notifyAdmins('backup', `Kontrola zálohy na ${row.name} selhala`, err.message));
}

// ---------------------------------------------------------------- restore

export interface Snapshot { id: string; time: string }
export async function snapshots(t: Target): Promise<Snapshot[]> {
  return (JSON.parse(await restic(t, ['snapshots', '--json', '--tag', 'orca-note'], 300_000)) as Row[]).map((s) => ({ id: s.id, time: s.time })).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

export async function startPostgres(pgdata: string, socketDir: string, extra: string[] = []): Promise<{ client: pg.Client; stop: () => Promise<void> }> {
  const log: string[] = [];
  const proc: ChildProcess = spawn(`${PG_BIN}/postgres`, ['-D', pgdata, '-c', 'listen_addresses=', '-c', `unix_socket_directories=${socketDir}`, '-c', 'archive_mode=off', '-c', 'hba_file=' + join(socketDir, 'hba.conf'), ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  const collect = (c: Buffer) => { log.push(c.toString()); if (log.length > 200) log.shift(); };
  proc.stdout!.on('data', collect);
  proc.stderr!.on('data', collect);
  let exited = false;
  const gone = new Promise<void>((r) => proc.on('exit', () => { exited = true; r(); }));
  const user = decodeURIComponent(new URL(config.databaseUrl).username);
  const database = new URL(config.databaseUrl).pathname.slice(1);
  const stop = async () => { if (!exited) proc.kill('SIGINT'); await gone; };
  for (let i = 0; i < 3600; i++) {
    if (exited) throw new Error(`Obnovená databáze se nespustila: ${log.join('').split('\n').filter((l) => /FATAL|PANIC|ERROR/.test(l)).slice(-3).join(' ') || log.slice(-3).join(' ')}`);
    const client = new pg.Client({ host: socketDir, user, database });
    client.on('error', () => {});
    try {
      await client.connect();
      if (!(await client.query('select pg_is_in_recovery() as r')).rows[0].r) return { client, stop: async () => { await client.end().catch(() => {}); await stop(); } };
      await client.end();
    } catch { await client.end().catch(() => {}); }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await stop();
  throw new Error('Přehrání žurnálu databáze trvá příliš dlouho.');
}

/** Rebuilds the database directory from one snapshot, up to `until` or to the last stored change. */
export async function restoreDatabase(t: Target, snapshot: Snapshot, pgdata: string, work: string, until?: string): Promise<{ client: pg.Client; stop: () => Promise<void>; base: string }> {
  await restic(t, ['restore', `${snapshot.id}:${dirs.stage}`, '--target', work]);
  const stamp = (n: string) => n.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z');
  const bases = (await readdir(join(work, 'base'))).sort().filter((n) => !until || stamp(n) <= until);
  const base = bases.at(-1);
  if (!base) throw new Error('Tato záloha nesahá tak daleko do minulosti. Vyber starší zálohu.');
  await mkdir(pgdata, { recursive: true, mode: 0o700 });
  await exec('tar', ['-xf', join(work, 'base', base, 'base.tar'), '-C', pgdata], { timeout: 6 * 3600_000 });
  await exec('tar', ['-xf', join(work, 'base', base, 'pg_wal.tar'), '-C', join(pgdata, 'pg_wal')], { timeout: 3600_000 });
  await chmod(pgdata, 0o700);
  await writeFile(join(pgdata, 'recovery.signal'), '');
  await writeFile(join(work, 'hba.conf'), 'local all all trust\n');
  const settings = ['-c', `restore_command=gzip -dc ${join(work, 'wal')}/%f.gz > %p`];
  if (until) settings.push('-c', `recovery_target_time=${until.replace('T', ' ').replace('Z', '+00')}`, '-c', 'recovery_target_action=promote');
  return { ...(await startPostgres(pgdata, work, settings)), base };
}

export const restoreBlobs = (t: Target, snapshot: Snapshot, into: string, extra: string[] = []) => restic(t, ['restore', `${snapshot.id}:${blobs}`, '--target', into, ...extra]);
export const restoreConfig = (t: Target, snapshot: Snapshot, into: string) => restic(t, ['restore', `${snapshot.id}:${CONFIG_DIR}`, '--target', into]);

const COUNTS = `select (select count(*)::int from users) as users, (select count(*)::int from objects where object_type = 'note' and state <> 'deleted') as notes,
  (select count(*)::int from objects where object_type = 'file' and state <> 'deleted') as files, (select coalesce(max(sequence), 0)::int from changes) as last_change`;

async function fileSha(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const c of createReadStream(path)) h.update(c as Buffer);
  return h.digest('hex');
}

/** Really restores the newest backup beside the live server and compares it. Nothing live is touched. */
export async function restoreTest(id: string): Promise<void> {
  const row = await db.one(sql`select * from backup_targets where id = ${id}`);
  if (!row) return;
  await exclusive(() => record(id, 'restore_test', async () => {
    const t = toTarget(row);
    const work = await mkdtemp(join(config.backupDir, 'test-'));
    try {
      const snap = (await snapshots(t)).at(-1);
      if (!snap) throw new Error('Na cíli zatím není žádná záloha.');
      const live = (await db.one(sql`select (select count(*) from users) as users, (select count(*) from objects where object_type = 'note' and state <> 'deleted') as notes, (select count(*) from objects where object_type = 'file' and state <> 'deleted') as files`))!;
      const pgx = await restoreDatabase(t, snap, join(work, 'pgdata'), work);
      let restored: Row;
      let wanted: string[];
      try {
        restored = (await pgx.client.query(COUNTS)).rows[0];
        wanted = (await pgx.client.query('select distinct sha256 from files')).rows.map((r) => r.sha256);
      } finally { await pgx.stop(); }
      const stored = new Set((await restic(t, ['ls', snap.id, '--json', blobs, '--recursive'])).split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Row).name as string));
      const missing = wanted.filter((s) => !stored.has(s));
      if (missing.length) throw new Error(`V záloze chybí ${missing.length} souborů z ${wanted.length}.`);
      const sample = wanted.sort(() => Math.random() - 0.5).slice(0, 25);
      if (sample.length) {
        await restoreBlobs(t, snap, join(work, 'blobs'), sample.flatMap((s) => ['--include', `/${s.slice(0, 2)}/${s.slice(2, 4)}/${s}`]));
        for (const s of sample) if ((await fileSha(join(work, 'blobs', s.slice(0, 2), s.slice(2, 4), s))) !== s) throw new Error('Obnovený soubor nesouhlasí s originálem.');
      }
      return { snapshot: snap.id, snapshot_time: snap.time, restored, live, files_verified: sample.length, files_listed: wanted.length };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  })).then(
    (d) => notifyAdmins('backup', `Zkušební obnova z ${row.name} prošla`, `Obnoveno ${d.restored.notes} poznámek a ${d.restored.files} souborů.`),
    (err: Error) => notifyAdmins('backup', `Zkušební obnova z ${row.name} selhala`, err.message),
  );
}
