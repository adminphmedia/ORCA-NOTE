import { readFile, rename, statfs, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { App } from '../app.ts';
import { config, VERSION } from '../config.ts';
import { db, json, sql, transaction, type Row } from '../db.ts';
import { ApiError, invalid, notFound } from '../errors.ts';
import { mail } from '../mail.ts';
import { audit, journal } from '../objects.ts';
import * as S from '../schemas.ts';
import { guardLastAdmin, listUsers } from '../users.ts';
import { oneTime } from './auth.ts';

/** Folder shared with the updater on the host. The API can only ask for an update, it cannot run one. */
const CONTROL_DIR = process.env.CONTROL_DIR ?? '/control';
const readControl = async (name: string): Promise<Row | null> => readFile(join(CONTROL_DIR, name), 'utf8').then((t) => JSON.parse(t) as Row, () => null);
export const newer = (a: string, b: string): boolean => {
  const parse = (v: string) => v.replace(/^v/, '').split('.').map(Number);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

export function adminRoutes(app: App): void {
  const tags = ['admin'];
  const admin = { auth: 'admin' as const };
  const step = { auth: 'admin' as const, stepUp: true };

  app.get('/admin/users', { config: admin, schema: { tags, response: { 200: S.listOf(S.User) } } }, async () => ({ items: (await listUsers(db)) as z.infer<typeof S.User>[] }));
  const one = async (id: string) => {
    const [u] = await listUsers(db, sql`u.id = ${id}`);
    if (!u) throw notFound('Uživatel neexistuje.');
    return u as z.infer<typeof S.User>;
  };
  app.get('/admin/users/:id', { config: admin, schema: { tags, params: S.IdParam, response: { 200: S.User } } }, (req) => one(req.params.id));
  app.patch('/admin/users/:id', { config: step, schema: { tags, summary: 'Role, zablokování a limit místa', params: S.IdParam, body: z.object({ role: S.Role.optional(), status: z.enum(['active', 'blocked']).optional(), storage_quota_bytes: z.number().int().min(0).nullable().optional() }), response: { 200: S.User } } }, async (req) => {
    const { id } = req.params;
    const b = req.body;
    await transaction(async (tx) => {
      if ((b.role && b.role !== 'admin') || b.status === 'blocked') await guardLastAdmin(tx, id);
      const n = await tx.run(sql`update users set role = coalesce(${b.role ?? null}, role), status = coalesce(${b.status ?? null}, status), quota_bytes = case when ${b.storage_quota_bytes !== undefined} then ${b.storage_quota_bytes ?? null}::bigint else quota_bytes end where id = ${id}`);
      if (!n) throw notFound('Uživatel neexistuje.');
      if (b.status === 'blocked') await tx.run(sql`update sessions set revoked_at = now() where user_id = ${id} and kind = 'web' and revoked_at is null`);
      await audit(tx, req.actor, 'user.updated', null, { user_id: id, ...b });
    });
    return one(id);
  });
  app.post('/admin/users/:id/sign-out', { config: step, schema: { tags, summary: 'Ukončí přihlášení a odpojí všechna zařízení', params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await db.run(sql`update sessions set revoked_at = now() where user_id = ${req.params.id} and revoked_at is null`);
    await db.run(sql`update devices set revoked_at = now() where user_id = ${req.params.id} and revoked_at is null`);
    await audit(db, req.actor, 'user.signed_out', null, { user_id: req.params.id });
    return S.ok;
  });
  app.post('/admin/users/:id/reset-mfa', { config: step, schema: { tags, summary: 'Uživatel si při dalším přihlášení nastaví druhý faktor znovu', params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await transaction(async (tx) => {
      if (!(await tx.run(sql`update users set totp_secret_enc = null, totp_enabled_at = null where id = ${req.params.id}`))) throw notFound();
      await tx.run(sql`delete from recovery_codes where user_id = ${req.params.id}`);
      await tx.run(sql`update sessions set revoked_at = now() where user_id = ${req.params.id} and kind = 'web' and revoked_at is null`);
      await audit(tx, req.actor, 'user.mfa_reset', null, { user_id: req.params.id });
    });
    return S.ok;
  });
  const LinkResult = z.object({ url: z.string(), expires_at: z.string(), email_sent: z.boolean() });
  app.post('/admin/users/:id/password-link', { config: step, schema: { tags, summary: 'Jednorázový odkaz pro nové heslo', params: S.IdParam, response: { 200: LinkResult } } }, async (req) => {
    const u = await one(req.params.id);
    const token = await transaction((tx) => oneTime(tx, 'password_reset', u.id, {}, 24 * 60));
    const url = `${config.publicUrl}/obnova-hesla?token=${token}`;
    await audit(db, req.actor, 'user.password_link', null, { user_id: u.id });
    return { url, expires_at: new Date(Date.now() + 86_400_000).toISOString(), email_sent: await mail(u.email, 'Nové heslo do ORCA NOTE', `Nové heslo si nastav zde, odkaz platí jeden den:\n${url}`).catch(() => false) };
  });
  app.post('/admin/users/:id/transfer', { config: step, schema: { tags, summary: 'Předá společný obsah jinému uživateli', description: 'Týká se jen společných prostorů. Osobní prostor zůstává soukromý.', params: S.IdParam, body: z.object({ to_user_id: S.Id }), response: { 200: z.object({ workspaces: z.number().int(), objects: z.number().int() }) } } }, async (req) => {
    const from = req.params.id;
    const to = req.body.to_user_id;
    if (from === to) throw invalid('Vyber jiného uživatele.');
    await one(to);
    return transaction(async (tx) => {
      const shared = sql`select id from objects where object_type = 'workspace' and data->>'kind' = 'shared' and state <> 'deleted'`;
      const owned = await tx.query(sql`select workspace_id from workspace_members where user_id = ${from} and role = 'owner' and workspace_id in (${shared})`);
      for (const w of owned) await tx.run(sql`insert into workspace_members (workspace_id, user_id, role) values (${w.workspace_id}, ${to}, 'owner') on conflict (workspace_id, user_id) do update set role = 'owner'`);
      await tx.run(sql`delete from workspace_members where user_id = ${from} and workspace_id in (${shared})`);
      const moved = await tx.query(sql`update objects set owner_id = ${to}, revision = revision + 1 where owner_id = ${from} and workspace_id in (${shared}) and state <> 'deleted' returning id, object_type, workspace_id, revision`);
      journal(tx, req.actor.userId, ...moved.map((o) => ({ event: 'access.permission_changed', objectId: o.id, objectType: o.object_type, workspaceId: o.workspace_id, revision: o.revision, aspects: ['access' as const, 'metadata' as const] })));
      await audit(tx, req.actor, 'user.transferred', null, { from, to, objects: moved.length });
      return { workspaces: owned.length, objects: moved.length };
    });
  });

  const Invite = z.object({ id: S.Id, email: z.string(), role: S.Role, created_at: z.string(), expires_at: z.string() });
  app.get('/admin/invites', { config: admin, schema: { tags, response: { 200: S.listOf(Invite) } } }, async () => ({ items: (await db.query(sql`select id, data->>'email' as email, data->>'role' as role, created_at, expires_at from one_time_tokens where kind = 'invite' and used_at is null and expires_at > now() order by created_at desc`)) as z.infer<typeof Invite>[] }));
  app.post('/admin/invites', { config: step, schema: { tags, body: z.object({ email: S.Email, role: S.Role.default('user'), storage_quota_bytes: z.number().int().min(0).nullable().optional(), workspace_id: S.Id.optional(), workspace_role: S.WorkspaceRole.exclude(['owner']).default('editor') }), response: { 201: LinkResult } } }, async (req, reply) => {
    const b = req.body;
    if (await db.one(sql`select 1 from users where email = ${b.email}`)) throw new ApiError(409, 'already_exists', 'Účet s tímto e-mailem už existuje.');
    const token = await transaction(async (tx) => {
      if (b.workspace_id && !(await tx.one(sql`select 1 from objects o where o.id = ${b.workspace_id} and o.data->>'kind' = 'shared' and access_level(o, ${req.actor.userId}) >= 3`))) throw notFound('Prostor neexistuje nebo ho nespravuješ.');
      await tx.run(sql`update one_time_tokens set used_at = now() where kind = 'invite' and data->>'email' = ${b.email} and used_at is null`);
      await audit(tx, req.actor, 'user.invited', null, { email: b.email, role: b.role });
      return oneTime(tx, 'invite', null, { email: b.email, role: b.role, quota_bytes: b.storage_quota_bytes ?? null, workspace_id: b.workspace_id, workspace_role: b.workspace_role }, 7 * 24 * 60);
    });
    const url = `${config.publicUrl}/pozvanka/${token}`;
    reply.code(201);
    return { url, expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(), email_sent: await mail(b.email, 'Pozvánka do ORCA NOTE', `Účet si založ na této adrese, odkaz platí týden:\n${url}`).catch(() => false) };
  });
  app.delete('/admin/invites/:id', { config: admin, schema: { tags, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    if (!(await db.run(sql`update one_time_tokens set used_at = now() where id = ${req.params.id} and kind = 'invite' and used_at is null`))) throw notFound();
    return S.ok;
  });

  // ------------------------------------------------------------- server
  const Settings = z.object({
    server_name: z.string().min(1).max(100), timezone: z.string().max(60), trash_retention_days: z.number().int().min(1).max(3650), journal_retention_days: z.number().int().min(7).max(3650),
    version_retention_days: z.number().int().min(1).max(36500).nullable().describe('null = verze poznámek se nemažou'),
  });
  const settings = async () => { const s = (await db.one(sql`select settings from instance`))!.settings; return { server_name: s.server_name ?? 'ORCA NOTE', timezone: s.timezone ?? 'Europe/Prague', trash_retention_days: s.trash_retention_days ?? 30, journal_retention_days: s.journal_retention_days ?? 90, version_retention_days: s.version_retention_days ?? null, email_configured: !!config.smtpUrl, public_url: config.publicUrl }; };
  const SettingsOut = Settings.extend({ email_configured: z.boolean(), public_url: z.string() });
  app.get('/admin/settings', { config: admin, schema: { tags, response: { 200: SettingsOut } } }, settings);
  app.patch('/admin/settings', { config: step, schema: { tags, body: Settings.partial(), response: { 200: SettingsOut } } }, async (req) => {
    if (req.body.timezone) { try { new Intl.DateTimeFormat('cs', { timeZone: req.body.timezone }); } catch { throw invalid('Neznámé časové pásmo.'); } }
    await db.run(sql`update instance set settings = settings || ${json(req.body)}::jsonb`);
    await audit(db, req.actor, 'server.settings', null, req.body);
    return settings();
  });
  app.post('/admin/test-email', { config: admin, schema: { tags, response: { 200: S.Ok } } }, async (req) => {
    const u = await one(req.actor.userId);
    try { if (!(await mail(u.email, 'Zkouška e-mailu z ORCA NOTE', 'Odesílání e-mailů funguje.'))) throw invalid('Odesílání e-mailů není nastavené (SMTP_URL).'); } catch (err) { if (err instanceof ApiError) throw err; throw new ApiError(502, 'unavailable', `E-mail se nepodařilo odeslat: ${(err as Error).message}`); }
    return S.ok;
  });

  const Status = z.object({
    version: z.string(), instance_id: S.Id, epoch: z.number().int(), started_at: z.string(), disk: z.object({ total_bytes: z.number(), free_bytes: z.number() }), database_bytes: z.number(), files_bytes: z.number(), load: z.array(z.number()),
    counts: z.object({ users: z.number(), notes: z.number(), files: z.number() }), queue: z.object({ waiting: z.number(), running: z.number(), failed: z.number(), oldest_waiting_at: z.string().nullable() }), worker_ok: z.boolean(), oldest_backup_at: z.string().nullable().describe('Čas poslední zálohy na cíli, který je nejvíc pozadu'), backup_targets: z.number().int(),
  });
  app.get('/admin/status', { config: admin, schema: { tags, response: { 200: Status } } }, async () => {
    const r = (await db.one(sql`select instance_id, epoch, pg_database_size(current_database()) as database_bytes, (select coalesce(sum(size), 0)::bigint from blobs) as files_bytes,
      (select count(*) from users) as users, (select count(*) from objects where object_type = 'note' and state <> 'deleted') as notes, (select count(*) from objects where object_type = 'file' and state <> 'deleted') as files,
      (select count(*) from jobs where status = 'queued') as waiting, (select count(*) from jobs where status = 'running') as running, (select count(*) from jobs where status = 'failed') as failed,
      (select min(run_at) from jobs where status = 'queued') as oldest, (select min(coalesce(last_success_at, 'epoch')) from backup_targets where enabled) as backup, (select count(*) from backup_targets where enabled) as targets from instance`))!;
    const fs = await statfs(config.dataDir);
    return {
      version: VERSION, instance_id: r.instance_id, epoch: r.epoch, started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(), disk: { total_bytes: fs.blocks * fs.bsize, free_bytes: fs.bavail * fs.bsize }, database_bytes: r.database_bytes, files_bytes: r.files_bytes, load: loadavg(),
      counts: { users: r.users, notes: r.notes, files: r.files }, queue: { waiting: r.waiting, running: r.running, failed: r.failed, oldest_waiting_at: r.oldest }, worker_ok: !r.oldest || r.running > 0 || Date.parse(r.oldest) > Date.now() - 5 * 60_000,
      oldest_backup_at: r.backup && Date.parse(r.backup) > 0 ? r.backup : null, backup_targets: r.targets,
    };
  });

  const Update = z.object({
    current_version: z.string(), available_version: z.string().nullable(), update_available: z.boolean(), notes: z.string().nullable(), checked_at: z.string().nullable(), updater_ready: z.boolean(),
    status: z.enum(['idle', 'requested', 'running', 'succeeded', 'failed', 'rolled_back']), message: z.string().nullable(), changed_at: z.string().nullable(),
  });
  const updateState = async () => {
    const [latest, status, request] = await Promise.all([readControl('out/latest.json'), readControl('out/status.json'), readControl('in/request.json')]);
    const available = typeof latest?.version === 'string' ? latest.version : null;
    return {
      current_version: VERSION, available_version: available, update_available: !!available && newer(available, VERSION), notes: latest?.notes ?? null, checked_at: latest?.checked_at ?? null, updater_ready: !!latest,
      // A server that lost power in the middle of an update must not stay blocked forever.
      status: request ? 'requested' : status?.status === 'running' && Date.parse(status.at) < Date.now() - 2 * 3600_000 ? 'failed' : (status?.status ?? 'idle'), message: status?.message ?? null, changed_at: status?.at ?? null,
    } as z.infer<typeof Update>;
  };
  app.get('/admin/update', { config: admin, schema: { tags, summary: 'Verze serveru a dostupná aktualizace', response: { 200: Update } } }, updateState);
  app.post('/admin/update', { config: step, schema: { tags, summary: 'Nainstaluje dostupnou verzi', description: 'Data zůstanou. Před aktualizací vznikne záloha databáze a při chybě se server vrátí k předchozí verzi. Během aktualizace je server krátce nedostupný.', response: { 202: Update } } }, async (req, reply) => {
    const s = await updateState();
    if (!s.updater_ready) throw invalid('Aktualizace na serveru ještě nejsou nastavené.');
    if (!s.update_available) throw invalid('Server už má nejnovější verzi.');
    if (s.status === 'requested' || s.status === 'running') throw invalid('Aktualizace už probíhá.');
    const tmp = join(CONTROL_DIR, 'in/request.tmp');
    await writeFile(tmp, JSON.stringify({ version: s.available_version, at: new Date().toISOString() }));
    await rename(tmp, join(CONTROL_DIR, 'in/request.json'));
    await audit(db, req.actor, 'server.update_requested', null, { from: VERSION, to: s.available_version });
    reply.code(202);
    return updateState();
  });

  const Audit = z.object({ id: z.string(), occurred_at: z.string(), actor_id: S.Id.nullable(), actor_label: z.string(), action: z.string(), object_id: S.Id.nullable(), object_type: z.string().nullable(), result: z.enum(['ok', 'denied']), ip: z.string().nullable(), detail: z.record(z.string(), z.unknown()) });
  app.get('/admin/audit', { config: admin, schema: { tags, summary: 'Auditní historie; záznamy nejde měnit ani mazat', querystring: S.PageQuery.extend({ user_id: S.Id.optional(), client_id: S.Id.optional(), action: z.string().max(100).optional().describe('Začátek názvu akce, například auth.'), after: S.IsoDate.optional(), before: S.IsoDate.optional() }), response: { 200: S.pageOf(Audit) } } }, async (req) => {
    const q = req.query;
    const cursor = q.cursor ? Number(q.cursor) : null;
    if (cursor !== null && !Number.isSafeInteger(cursor)) throw invalid('Neplatný ukazatel stránky.');
    const rows = await db.query(sql`select a.*, coalesce(u.name, c.name, 'Server') as label, o.object_type from audit_events a left join users u on u.id = a.user_id left join integration_clients c on c.id = a.client_id left join objects o on o.id = a.object_id
      where (${cursor}::bigint is null or a.id < ${cursor}) and (${q.user_id ?? null}::uuid is null or a.user_id = ${q.user_id ?? null}) and (${q.client_id ?? null}::uuid is null or a.client_id = ${q.client_id ?? null})
        and (${q.action ?? null}::text is null or starts_with(a.action, ${q.action ?? null})) and (${q.after ?? null}::timestamptz is null or a.at >= ${q.after ?? null}) and (${q.before ?? null}::timestamptz is null or a.at < ${q.before ?? null})
      order by a.id desc limit ${q.limit + 1}`);
    const more = rows.length > q.limit;
    if (more) rows.pop();
    return { items: rows.map((r) => ({ id: String(r.id), occurred_at: r.at, actor_id: r.user_id ?? r.client_id, actor_label: r.label, action: r.action, object_id: r.object_id, object_type: r.object_type, result: /failed|denied/.test(r.action) ? ('denied' as const) : ('ok' as const), ip: r.ip, detail: r.detail })), next_cursor: more ? String(rows.at(-1)!.id) : null };
  });
}
