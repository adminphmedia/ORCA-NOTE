import { generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import type { App } from '../app.ts';
import { db, json, sql, type Row } from '../db.ts';
import { invalid, notFound } from '../errors.ts';
import { enqueue } from '../files.ts';
import { decrypt, encrypt } from '../lib/crypto.ts';
import { audit } from '../objects.ts';
import * as S from '../schemas.ts';
import type { TargetSecrets } from '../worker/backup.ts';

/** New SSH key for one NAS. The private half stays encrypted in the database. */
export function sshKey(): { private_key: string; public_key: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawKey = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
  const part = (b: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(b.length); return Buffer.concat([len, b]); };
  return { private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, public_key: `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(rawKey)]).toString('base64')} orca-note` };
}

export function backupRoutes(app: App): void {
  const tags = ['backups'];
  const admin = { auth: 'admin' as const };
  const step = { auth: 'admin' as const, stepUp: true };

  const Target = z.object({
    id: S.Id, name: z.string(), location: z.string(), kind: z.enum(['rest', 'sftp', 'folder']), address: z.string(), enabled: z.boolean(), connection: z.enum(['ok', 'unreachable', 'auth_failed', 'unknown']),
    last_seen_at: z.string().nullable(), last_change_backup_at: z.string().nullable(), last_full_backup_at: z.string().nullable(), last_files_backup_at: z.string().nullable(), pending_bytes: z.number(),
    credentials_set: z.boolean(), ssh_public_key: z.string().nullable().describe('Jen u SFTP: vlož ho na Synology do ~/.ssh/authorized_keys'), last_error: z.string().nullable(),
    last_restore_test: z.object({ finished_at: z.string(), ok: z.boolean(), detail: z.string() }).nullable(),
  });
  const load = async (where = sql`true`) => (await db.query(sql`select t.*, r.finished_at as rt_at, r.status as rt_status, r.error as rt_error, r.detail as rt_detail,
      (select coalesce(sum(size), 0)::bigint from blobs where created_at > coalesce(t.last_success_at, '-infinity')) as pending_bytes
    from backup_targets t left join lateral (select * from backup_runs where target_id = t.id and kind = 'restore_test' and status <> 'running' order by started_at desc limit 1) r on true where ${where} order by t.created_at`)).map((r) => {
    const s = JSON.parse(decrypt(r.secrets_enc)) as TargetSecrets & { public_key?: string };
    return {
      id: r.id, name: r.name, location: r.location, kind: r.kind, address: r.repository.replace(/^(rest|sftp):/, ''), enabled: r.enabled, connection: r.connection, last_seen_at: r.last_seen_at,
      last_change_backup_at: r.last_success_at, last_full_backup_at: r.last_full_at, last_files_backup_at: r.last_success_at, pending_bytes: r.pending_bytes, credentials_set: !!(s.password || s.private_key || r.kind === 'folder'),
      ssh_public_key: s.public_key ?? null, last_error: r.last_error,
      last_restore_test: r.rt_at ? { finished_at: r.rt_at, ok: r.rt_status === 'succeeded', detail: r.rt_error ?? `Obnoveno ${r.rt_detail.restored?.notes ?? 0} poznámek a ${r.rt_detail.restored?.files ?? 0} souborů.` } : null,
    } as z.infer<typeof Target>;
  });

  app.get('/admin/backups', {
    config: admin, schema: { tags, summary: 'Cíle záloh a celkový stav', response: { 200: z.object({ targets: z.array(Target), interval_minutes: z.number(), backup_hour: z.number().int(), encryption_key_set: z.boolean(), vm_image_status: z.literal('unknown') }) } },
  }, async () => {
    const s = (await db.one(sql`select settings from instance`))!.settings;
    return { targets: await load(), interval_minutes: Number(process.env.BACKUP_INTERVAL_MINUTES ?? '5'), backup_hour: s.backup_hour ?? 2, encryption_key_set: !!process.env.BACKUP_PASSWORD, vm_image_status: 'unknown' as const };
  });

  const Input = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('rest'), name: z.string().min(1).max(100), location: z.string().max(200).default(''), url: z.url({ protocol: /^https?$/ }).max(500), username: z.string().max(100), password: z.string().max(500) }),
    z.object({ kind: z.literal('sftp'), name: z.string().min(1).max(100), location: z.string().max(200).default(''), host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,250}$/), port: z.number().int().min(1).max(65535).default(22), username: z.string().regex(/^[A-Za-z0-9_][\w.-]{0,63}$/), path: z.string().regex(/^\/[\w./ -]{1,300}$/) }),
    z.object({ kind: z.literal('folder'), name: z.string().min(1).max(100), location: z.string().max(200).default(''), path: z.string().regex(/^\/backup-targets\/[\w.-]{1,100}$/).describe('Složka připojená do serveru, vždy pod /backup-targets/') }),
  ]);
  app.post('/admin/backups/targets', {
    config: step, schema: { tags, summary: 'Přidá Synology', description: '`rest` = Restic REST Server v Container Manageru (doporučeno, nejde z něj mazat). `sftp` = každý Synology se zapnutým SFTP. `folder` = připojená složka.', body: Input, response: { 201: Target } },
  }, async (req, reply) => {
    const b = req.body;
    if (!process.env.BACKUP_PASSWORD) throw invalid('Na serveru chybí šifrovací klíč záloh (BACKUP_PASSWORD).');
    let repository: string;
    let secrets: TargetSecrets & { public_key?: string } = {};
    if (b.kind === 'rest') { repository = `rest:${b.url.replace(/\/*$/, '/')}`; secrets = { username: b.username, password: b.password }; }
    else if (b.kind === 'sftp') { repository = `sftp:${b.username}@${b.host}:${b.path}`; secrets = { ...sshKey(), host: b.host, port: b.port }; }
    else repository = b.path;
    const row = (await db.one(sql`insert into backup_targets (name, location, kind, repository, secrets_enc) values (${b.name}, ${b.location}, ${b.kind}, ${repository}, ${encrypt(JSON.stringify(secrets))}) returning id`))!;
    await audit(db, req.actor, 'backup.target_added', null, { target_id: row.id, name: b.name });
    if (b.kind !== 'sftp') await enqueue(db, 'backup_test', { target_id: row.id }, { maxAttempts: 1 });
    reply.code(201);
    return (await load(sql`t.id = ${row.id}`))[0]!;
  });
  app.patch('/admin/backups/targets/:id', { config: step, schema: { tags, params: S.IdParam, body: z.object({ name: z.string().min(1).max(100).optional(), location: z.string().max(200).optional(), enabled: z.boolean().optional(), username: z.string().max(100).optional(), password: z.string().max(500).optional(), forget_host_key: z.boolean().optional().describe('Po výměně NAS: přijme jeho novou identitu') }), response: { 200: Target } } }, async (req) => {
    const t = await db.one(sql`select * from backup_targets where id = ${req.params.id}`);
    if (!t) throw notFound();
    const b = req.body;
    const secrets = JSON.parse(decrypt(t.secrets_enc)) as TargetSecrets;
    if (b.username) secrets.username = b.username;
    if (b.password) secrets.password = b.password;
    if (b.forget_host_key) delete secrets.known_host;
    await db.run(sql`update backup_targets set name = ${b.name ?? t.name}, location = ${b.location ?? t.location}, enabled = ${b.enabled ?? t.enabled}, secrets_enc = ${encrypt(JSON.stringify(secrets))} where id = ${t.id}`);
    await audit(db, req.actor, 'backup.target_updated', null, { target_id: t.id, fields: Object.keys(b) });
    return (await load(sql`t.id = ${t.id}`))[0]!;
  });
  app.delete('/admin/backups/targets/:id', { config: step, schema: { tags, summary: 'Přestane na cíl zálohovat; uložené zálohy na Synology zůstanou', params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    if (!(await db.run(sql`delete from backup_targets where id = ${req.params.id}`))) throw notFound();
    await audit(db, req.actor, 'backup.target_removed', null, { target_id: req.params.id });
    return S.ok;
  });
  const start = (kind: string, action: string) => async (req: { params: { id: string }; actor: { userId: string } }) => {
    if (!(await db.one(sql`select 1 from backup_targets where id = ${req.params.id}`))) throw notFound();
    await enqueue(db, kind, { target_id: req.params.id }, { dedupe: `${kind}:${req.params.id}`, maxAttempts: 1 });
    await audit(db, req.actor, action, null, { target_id: req.params.id });
    return S.ok;
  };
  app.post('/admin/backups/targets/:id/test', { config: admin, schema: { tags, summary: 'Vyzkouší spojení; výsledek je v `connection` a `last_error`', params: S.IdParam, response: { 200: S.Ok } } }, start('backup_test', 'backup.test'));
  app.post('/admin/backups/targets/:id/restore-test', { config: admin, schema: { tags, summary: 'Zkušební obnova vedle běžícího serveru', params: S.IdParam, response: { 200: S.Ok } } }, start('restore_test', 'backup.restore_test'));
  app.post('/admin/backups/run', { config: admin, schema: { tags, summary: 'Zálohovat nyní', body: z.object({ target_id: S.Id.optional(), full: z.boolean().default(false) }), response: { 200: S.Ok } } }, async (req) => {
    await enqueue(db, 'backup_now', req.body, { dedupe: `backup_now:${req.body.target_id ?? 'all'}`, maxAttempts: 1 });
    await audit(db, req.actor, 'backup.started', null, req.body);
    return S.ok;
  });
  app.put('/admin/backups/schedule', { config: admin, schema: { tags, body: z.object({ backup_hour: z.number().int().min(0).max(23) }), response: { 200: S.Ok } } }, async (req) => {
    await db.run(sql`update instance set settings = settings || ${json(req.body)}::jsonb`);
    return S.ok;
  });
  const Run = z.object({ id: S.Id, target_id: S.Id.nullable().describe('null = úplná záloha databáze připravená na serveru'), kind: z.enum(['full', 'changes', 'check', 'restore_test']), status: z.enum(['running', 'succeeded', 'failed']), size_bytes: z.number().nullable(), started_at: z.string(), finished_at: z.string().nullable(), error: z.string().nullable(), detail: z.record(z.string(), z.unknown()) });
  app.get('/admin/backups/runs', { config: admin, schema: { tags, querystring: z.object({ target_id: S.Id.optional(), kind: Run.shape.kind.optional(), status: Run.shape.status.optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), response: { 200: S.listOf(Run) } } }, async (req) => {
    const q = req.query;
    return { items: (await db.query(sql`select * from backup_runs where (${q.target_id ?? null}::uuid is null or target_id = ${q.target_id ?? null}) and (${q.kind ?? null}::text is null or kind = ${q.kind ?? null}) and (${q.status ?? null}::text is null or status = ${q.status ?? null}) order by started_at desc limit ${q.limit}`)).map((r: Row) => ({ ...r, size_bytes: r.detail.size_bytes ?? null })) as z.infer<typeof Run>[] };
  });
}
