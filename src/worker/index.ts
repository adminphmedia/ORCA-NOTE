import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { config } from '../config.ts';
import { db, json, pool, sql, transaction, type Row } from '../db.ts';
import { deliverWebhooks, dispatchWebhooks } from '../integration/webhooks.ts';
import { audit, journal, purge, reindex } from '../objects.ts';
import { adopt, blobPath, prepareStorage, tmpDir } from '../storage.ts';
import { alertStale, baseBackup, checkRepository, pushAll, restoreTest, testTarget, hasBase } from './backup.ts';
import { importEnex } from './enex.ts';
import { runExport } from './export.ts';
import { extract, thumbnail } from './extract.ts';
import { notify } from './notify.ts';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

async function processFile(p: Row): Promise<void> {
  const f = await db.one(sql`select f.*, o.title, o.state from files f join objects o on o.id = f.object_id where f.object_id = ${p.object_id} and f.version = ${p.version} and f.current`);
  if (!f || f.state === 'deleted') return;
  const path = blobPath(f.sha256);
  let thumb: string | null = null;
  try {
    const image = await thumbnail(path, f.mime_type);
    if (image) {
      const tmp = join(tmpDir(), randomUUID());
      await writeFile(tmp, image, { mode: 0o640 });
      thumb = (await transaction((tx) => adopt(tx, tmp))).sha256;
    }
  } catch (err) { console.warn('Náhled se nevytvořil', p.object_id, (err as Error).message.split('\n')[0]); }
  if (thumb) await db.run(sql`update files set thumb_sha256 = ${thumb} where object_id = ${p.object_id} and version = ${p.version}`);
  const result = await extract(path, f.mime_type);
  await transaction(async (tx) => {
    const n = await tx.run(sql`update files set text = ${result.text}, text_source = ${result.source}, page_count = ${result.pages}, text_status = 'done', text_error = null where object_id = ${p.object_id} and version = ${p.version} and current`);
    if (!n) return;
    const o = (await tx.one(sql`update objects set revision = revision + 1 where id = ${p.object_id} and state <> 'deleted' returning *`))!;
    if (!o) return;
    await reindex(tx, o, result.text ?? '');
    journal(tx, null, { event: result.source === 'ocr' ? 'document.ocr_completed' : 'document.extraction_completed', objectId: o.id, objectType: 'file', workspaceId: o.workspace_id, revision: o.revision, aspects: ['content'] });
  });
}

async function transfer(id: string, fn: () => Promise<{ result: Row; path?: string }>): Promise<void> {
  const t = (await db.one(sql`update transfers set status = 'running' where id = ${id} returning *`))!;
  try {
    const { result, path } = await fn();
    await db.run(sql`update transfers set status = 'done', result = ${json(result)}::jsonb, file_path = ${path ?? null}, finished_at = now() where id = ${id}`);
    await notify(t.user_id, t.direction, t.direction === 'import' ? 'Import z Evernote je hotový' : 'Export je připravený ke stažení', t.direction === 'import' ? `Převzato poznámek: ${result.notes}, už tu byly: ${result.skipped}, nepovedlo se: ${result.failed.length}.` : null);
  } catch (err) {
    await db.run(sql`update transfers set status = 'failed', error = ${(err as Error).message.slice(0, 1000)}, finished_at = now() where id = ${id}`);
    await notify(t.user_id, t.direction, t.direction === 'import' ? 'Import z Evernote selhal' : 'Export selhal', (err as Error).message.slice(0, 500));
  }
}

const HANDLERS: Record<string, (p: Row) => Promise<void>> = {
  process_file: processFile,
  import_enex: (p) => transfer(p.transfer_id, async () => ({ result: await importEnex(p.transfer_id) })),
  export: (p) => transfer(p.transfer_id, () => runExport(p.transfer_id)),
  backup_test: (p) => testTarget(p.target_id),
  backup_now: async (p) => { if (p.full) await baseBackup(); await pushAll(p.target_id); },
  restore_test: (p) => restoreTest(p.target_id),
  backup_check: (p) => checkRepository(p.target_id),
};

const LANES: Record<string, string[]> = {
  files: ['process_file'], transfers: ['import_enex', 'export'], backup: ['backup_test', 'backup_now', 'restore_test', 'backup_check'],
};

export async function runOne(kinds = Object.keys(HANDLERS)): Promise<boolean> {
  const job = await db.one(sql`update jobs set status = 'running', locked_at = now(), attempts = attempts + 1 where id = (
    select id from jobs where status = 'queued' and run_at <= now() + interval '1 ms' and kind = any (${kinds}) order by run_at, id for update skip locked limit 1) returning *`);
  if (!job) return false;
  try {
    await HANDLERS[job.kind]!(job.payload);
    await db.run(sql`update jobs set status = 'done', finished_at = now() where id = ${job.id}`);
  } catch (err) {
    const message = (err as Error).message.slice(0, 1000);
    const final = job.attempts >= job.max_attempts;
    console.error(`Úloha ${job.kind} selhala (${job.attempts}/${job.max_attempts}): ${message}`);
    await db.run(sql`update jobs set status = ${final ? 'failed' : 'queued'}, error = ${message}, run_at = now() + make_interval(secs => ${30 * 4 ** job.attempts}), finished_at = ${final ? sql`now()` : sql`null`} where id = ${job.id}`);
    if (final && job.kind === 'process_file') await db.run(sql`update files set text_status = 'failed', text_error = 'Ze souboru se nepodařilo získat text.' where object_id = ${job.payload.object_id} and version = ${job.payload.version}`);
  }
  return true;
}

export async function dueReminders(): Promise<void> {
  const due = await db.query(sql`update reminders r set notified_at = now() from objects o where o.id = r.object_id and r.notified_at is null and r.done_at is null and r.remind_at <= now() and o.state = 'active'
    and access_level(o, r.user_id) >= 1 returning r.user_id, r.object_id, r.message, o.title`);
  for (const r of due) await notify(r.user_id, 'reminder', `Připomínka: ${r.title || 'Bez názvu'}`, r.message, r.object_id);
}

export async function housekeeping(): Promise<void> {
  const s = (await db.one(sql`select settings from instance`))!.settings as Row;
  for (const o of await db.query(sql`select * from objects where state = 'trashed' and trashed_with = id and trashed_at < now() - make_interval(days => ${s.trash_retention_days ?? 30}) limit 1000`)) {
    await transaction(async (tx) => {
      const locked = await tx.one(sql`select * from objects where id = ${o.id} and state = 'trashed' for update`);
      if (locked) { await purge(tx, null, locked); await audit(tx, {}, 'trash.expired', o.id); }
    });
  }
  await transaction(async (tx) => {
    const cut = await tx.one(sql`select max(sequence) as s from changes where occurred_at < now() - make_interval(days => ${s.journal_retention_days ?? 90})`);
    if (cut?.s) {
      await tx.run(sql`update instance set settings = settings || jsonb_build_object('journal_floor', ${cut.s}::bigint)`);
      await tx.run(sql`delete from changes where sequence <= ${cut.s}`);
    }
  });
  await db.run(sql`delete from sync_ops where created_at < now() - interval '90 days'`);
  await db.run(sql`delete from one_time_tokens where expires_at < now() - interval '1 day'`);
  await db.run(sql`delete from sessions where coalesce(revoked_at, expires_at) < now() - interval '30 days'`);
  await db.run(sql`delete from jobs where status in ('done','failed') and finished_at < now() - interval '14 days'`);
  await db.run(sql`update jobs set status = 'queued' where status = 'running' and locked_at < now() - interval '13 hours'`);
  await db.run(sql`delete from webhook_deliveries where created_at < now() - interval '30 days'`);
  await db.run(sql`delete from backup_runs where started_at < now() - interval '400 days'`);
  await db.run(sql`delete from uploads where created_at < now() - interval '3 days'`);
  if (s.version_retention_days) await db.run(sql`delete from versions v where created_at < now() - make_interval(days => ${s.version_retention_days}) and revision < (select max(revision) from versions x where x.object_id = v.object_id)`);
  for (const t of await db.query(sql`update transfers set file_path = null where finished_at < now() - interval '7 days' and file_path is not null returning id`)) await rm(join(config.dataDir, 'exports', `${t.id}.zip`), { force: true });
  for (const name of await readdir(tmpDir())) {
    const age = await stat(join(tmpDir(), name)).then((x) => Date.now() - x.mtimeMs, () => 0);
    if (age > 4 * 86_400_000) await rm(join(tmpDir(), name), { recursive: true, force: true });
  }
  await cleanBlobs();
}

/** Deletes stored files nothing refers to. The 30-day delay covers restores and uploads in progress. */
export async function cleanBlobs(days = 30): Promise<number> {
  await db.run(sql`update blobs b set unreferenced_since = case when exists (select 1 from files f where f.sha256 = b.sha256 or f.thumb_sha256 = b.sha256) then null else coalesce(unreferenced_since, now()) end
    where (unreferenced_since is null) = not exists (select 1 from files f where f.sha256 = b.sha256 or f.thumb_sha256 = b.sha256)`);
  let count = 0;
  for (const b of await db.query(sql`select sha256 from blobs where unreferenced_since < now() - make_interval(days => ${days}) limit 5000`)) {
    await transaction(async (tx) => {
      const gone = await tx.run(sql`delete from blobs b where sha256 = ${b.sha256} and unreferenced_since is not null and not exists (select 1 from files f where f.sha256 = b.sha256 or f.thumb_sha256 = b.sha256)`);
      if (gone) { await rm(blobPath(b.sha256), { force: true }); count++; }
    });
  }
  return count;
}

async function scheduleBackups(): Promise<void> {
  const s = (await db.one(sql`select settings, extract(hour from now() at time zone coalesce(settings->>'timezone', 'Europe/Prague'))::int as hour from instance`))!;
  const last = await db.one(sql`select started_at from backup_runs where kind = 'full' and status = 'succeeded' order by started_at desc limit 1`);
  const age = last ? Date.now() - Date.parse(last.started_at) : Infinity;
  // The local copy is made even without any NAS: it also lets old journal files be removed.
  if (!(await hasBase()) || age > 26 * 3600_000 || (age > 20 * 3600_000 && s.hour === (s.settings.backup_hour ?? 2))) await baseBackup();
  if (!(await db.one(sql`select 1 from backup_targets where enabled`))) return;
  await pushAll();
  await alertStale();
  for (const [kind, days] of [['check', 7], ['restore_test', 30]] as const) {
    if (s.hour !== ((s.settings.backup_hour ?? 2) + 1) % 24) break;
    const t = await db.one(sql`select t.id from backup_targets t where enabled and last_success_at is not null and not exists (select 1 from backup_runs r where r.target_id = t.id and r.kind = ${kind} and r.started_at > now() - make_interval(days => ${days}))
      order by (select max(started_at) from backup_runs r where r.target_id = t.id and r.kind = ${kind}) nulls first limit 1`);
    if (t) await (kind === 'check' ? checkRepository(t.id) : restoreTest(t.id));
  }
}

export async function startWorker(): Promise<() => Promise<void>> {
  await prepareStorage();
  await db.run(sql`update jobs set status = 'queued' where status = 'running'`);
  await db.run(sql`update backup_runs set status = 'failed', finished_at = now(), error = 'Server byl během zálohy restartován.' where status = 'running'`);
  let stopping = false;
  const wake = new Set<() => void>();
  const nap = (ms: number) => new Promise<void>((r) => { const done = () => { clearTimeout(t); wake.delete(done); r(); }; const t = setTimeout(done, ms); wake.add(done); });
  const loop = async (name: string, ms: number, fn: () => Promise<unknown>) => {
    while (!stopping) {
      try { while ((await fn()) === true && !stopping); } catch (err) { console.error(`${name}: ${(err as Error).message}`); }
      if (!stopping) await nap(ms);
    }
  };
  const listener = new pg.Client({ connectionString: config.databaseUrl });
  listener.on('error', (e) => console.error('Naslouchání úlohám skončilo, úlohy se dál kontrolují pravidelně.', e.message));
  await listener.connect();
  await listener.query('listen orca_jobs');
  listener.on('notification', () => wake.forEach((w) => w()));
  const backupMinutes = Number(process.env.BACKUP_INTERVAL_MINUTES ?? '5');
  let lastBackup = 0;
  let lastClean = 0;
  const loops = [
    loop('Soubory', 5000, () => runOne(LANES.files)), loop('Soubory', 5000, () => runOne(LANES.files)), loop('Přenosy', 5000, () => runOne(LANES.transfers)), loop('Úlohy záloh', 5000, () => runOne(LANES.backup)),
    loop('Připomínky', 15_000, dueReminders), loop('Webhooky', 5000, async () => { await dispatchWebhooks(); await deliverWebhooks(); }),
    loop('Zálohy', 20_000, async () => { if (Date.now() - lastBackup < backupMinutes * 60_000) return; lastBackup = Date.now(); await scheduleBackups(); }),
    loop('Úklid', 60_000, async () => { if (Date.now() - lastClean < 3600_000) return; lastClean = Date.now(); await housekeeping(); }),
  ];
  return async () => {
    stopping = true;
    wake.forEach((w) => w());
    await Promise.race([Promise.all(loops), new Promise((r) => setTimeout(r, 20_000))]);
    await listener.end();
    await pool.end();
  };
}
