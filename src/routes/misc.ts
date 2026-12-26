import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { z } from 'zod';
import type { App } from '../app.ts';
import { loadSession } from '../auth.ts';
import { API_VERSION, config, VERSION } from '../config.ts';
import { db, json, sql, transaction } from '../db.ts';
import { invalid, notFound } from '../errors.ts';
import { enqueue } from '../files.ts';
import { getObject, lockObject, EDIT, createObject } from '../objects.ts';
import * as S from '../schemas.ts';

export const FEATURES = [
  'notes', 'notebooks', 'notebook_stacks', 'tags', 'versions', 'templates', 'search', 'saved_searches', 'shortcuts', 'trash', 'files', 'ocr', 'resumable_upload',
  'tasks', 'reminders', 'calendar_feed', 'sharing', 'public_links', 'workspaces', 'import_enex', 'export', 'capture', 'devices', 'offline_sync', 'live_events',
  'projects', 'contacts', 'assets', 'meetings', 'transcripts', 'admin', 'audit', 'backups', 'orca_memory',
];

const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const icsDate = (iso: string) => new Date(iso).toISOString().replace(/[-:]|\.\d{3}/g, '');
/** RFC 5545 limits a line to 75 bytes. */
const fold = (line: string) => {
  const out: string[] = [];
  let cur = '';
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch) > 73) { out.push(cur); cur = ''; }
    cur += ch;
  }
  return [...out, cur].join('\r\n ');
};

export function miscRoutes(app: App): void {
  app.get('/system/info', {
    config: { auth: 'none' },
    schema: { tags: ['system'], summary: 'Co server umí; UI podle `features` skrývá nehotové části', response: { 200: z.object({ instance_id: S.Id, name: z.string(), version: z.string(), api_version: z.string(), features: z.array(z.string()) }) } },
  }, async () => {
    const i = (await db.one(sql`select instance_id, settings from instance`))!;
    return { instance_id: i.instance_id, name: i.settings.server_name ?? 'ORCA NOTE', version: VERSION, api_version: API_VERSION, features: [...FEATURES, ...(config.smtpUrl ? ['email'] : [])] };
  });

  // ------------------------------------------------------------- reminders
  const Reminder = z.object({ id: S.Id, object_id: S.Id, object_type: z.string(), object_title: z.string(), remind_at: z.string(), message: z.string().nullable(), done_at: z.string().nullable(), notified_at: z.string().nullable() });
  const reminder = sql`select r.*, o.object_type, o.title as object_title from reminders r join objects o on o.id = r.object_id`;
  app.get('/reminders', { schema: { tags: ['reminders'], querystring: z.object({ object_id: S.Id.optional(), done: S.Bool.default(false) }), response: { 200: S.listOf(Reminder) } } }, async (req) => ({
    items: (await db.query(sql`${reminder} where r.user_id = ${req.actor.userId} and access_level(o, ${req.actor.userId}) >= 1 and o.state in ('active','archived') and (r.done_at is not null) = ${req.query.done}
      and (${req.query.object_id ?? null}::uuid is null or r.object_id = ${req.query.object_id ?? null}) order by r.remind_at limit 1000`)) as z.infer<typeof Reminder>[],
  }));
  app.post('/reminders', { schema: { tags: ['reminders'], body: z.object({ object_id: S.Id, remind_at: S.IsoDate, message: z.string().max(1000).optional() }), response: { 201: Reminder } } }, async (req, reply) => {
    await getObject(db, req.actor, req.body.object_id);
    const r = (await db.one(sql`insert into reminders (user_id, object_id, remind_at, message) values (${req.actor.userId}, ${req.body.object_id}, ${req.body.remind_at}, ${req.body.message ?? null}) returning id`))!;
    reply.code(201);
    return (await db.one(sql`${reminder} where r.id = ${r.id}`)) as z.infer<typeof Reminder>;
  });
  app.patch('/reminders/:id', { schema: { tags: ['reminders'], params: S.IdParam, body: z.object({ remind_at: S.IsoDate.optional(), message: z.string().max(1000).nullable().optional(), done: z.boolean().optional() }), response: { 200: Reminder } } }, async (req) => {
    const b = req.body;
    const n = await db.run(sql`update reminders set remind_at = coalesce(${b.remind_at ?? null}::timestamptz, remind_at), notified_at = case when ${b.remind_at !== undefined} then null else notified_at end,
      message = case when ${b.message !== undefined} then ${b.message ?? null} else message end, done_at = case when ${b.done ?? null}::boolean is null then done_at when ${b.done ?? null}::boolean then now() end
      where id = ${req.params.id} and user_id = ${req.actor.userId}`);
    if (!n) throw notFound();
    return (await db.one(sql`${reminder} where r.id = ${req.params.id}`)) as z.infer<typeof Reminder>;
  });
  app.delete('/reminders/:id', { schema: { tags: ['reminders'], params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    if (!(await db.run(sql`delete from reminders where id = ${req.params.id} and user_id = ${req.actor.userId}`))) throw notFound();
    return S.ok;
  });

  const Notification = z.object({ id: S.Id, kind: z.string(), title: z.string(), body: z.string().nullable(), object_id: S.Id.nullable(), created_at: z.string(), read_at: z.string().nullable() });
  app.get('/notifications', { schema: { tags: ['notifications'], querystring: z.object({ unread: S.Bool.optional() }), response: { 200: S.listOf(Notification).extend({ unread_count: z.number().int() }) } } }, async (req) => ({
    items: (await db.query(sql`select * from notifications where user_id = ${req.actor.userId} and (not ${!!req.query.unread} or read_at is null) order by created_at desc limit 100`)) as z.infer<typeof Notification>[],
    unread_count: (await db.one(sql`select count(*) as n from notifications where user_id = ${req.actor.userId} and read_at is null`))!.n,
  }));
  app.post('/notifications/read', { schema: { tags: ['notifications'], body: z.object({ ids: z.array(S.Id).max(1000).optional().describe('Bez seznamu označí vše') }), response: { 200: S.Ok } } }, async (req) => {
    await db.run(sql`update notifications set read_at = now() where user_id = ${req.actor.userId} and read_at is null and (${req.body.ids ?? null}::uuid[] is null or id = any (${req.body.ids ?? null}))`);
    return S.ok;
  });

  app.get('/calendar/:file', { config: { auth: 'none', rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags: ['calendar'], summary: 'Úkoly a schůzky pro kalendář v telefonu (iCalendar)', description: 'Adresu vydá `POST /me/tokens` s rozsahem `calendar`.', params: z.object({ file: z.string() }) } }, async (req, reply) => {
    const s = await loadSession(req.params.file.replace(/\.ics$/, ''));
    if (!s || s.scope !== 'calendar' || s.revoked_at || s.status !== 'active' || (s.expires_at && s.expires_at < new Date().toISOString())) throw notFound();
    const rows = await db.query(sql`select o.id, o.object_type, o.title, o.data, o.updated_at from objects o where access_level(o, ${s.user_id}) >= 1 and o.state = 'active'
      and ((o.object_type = 'task' and o.data->>'due_at' is not null and not coalesce((o.data->>'done')::boolean, false) and coalesce(o.data->>'assignee_id', o.owner_id::text) = ${s.user_id}::text) or (o.object_type = 'meeting' and o.data->>'starts_at' is not null)) limit 5000`);
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ORCA NOTE//CS', 'X-WR-CALNAME:ORCA NOTE'];
    for (const r of rows) {
      const start = r.data.due_at ?? r.data.starts_at;
      const end = r.data.ends_at ?? new Date(Date.parse(start) + 30 * 60_000).toISOString();
      lines.push('BEGIN:VEVENT', `UID:${r.id}@orca-note`, `DTSTAMP:${icsDate(r.updated_at)}`, `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`, `SUMMARY:${icsText(r.object_type === 'task' ? `✓ ${r.title}` : r.title)}`);
      if (r.data.location) lines.push(`LOCATION:${icsText(r.data.location)}`);
      if (r.data.repeat_rule) lines.push(`RRULE:${r.data.repeat_rule}`);
      lines.push('END:VEVENT');
    }
    return reply.header('content-type', 'text/calendar; charset=utf-8').send(`${[...lines, 'END:VCALENDAR'].map(fold).join('\r\n')}\r\n`);
  });

  // ------------------------------------------------------------- import and export
  const Transfer = z.object({ id: S.Id, direction: z.enum(['import', 'export']), format: z.string(), status: z.enum(['queued', 'running', 'done', 'failed']), result: z.record(z.string(), z.unknown()), error: z.string().nullable(), created_at: z.string(), finished_at: z.string().nullable() });
  const transfer = async (userId: string, id: string) => {
    const t = await db.one(sql`select * from transfers where id = ${id} and user_id = ${userId}`);
    if (!t) throw notFound();
    return t;
  };
  app.get('/transfers', { schema: { tags: ['transfers'], response: { 200: S.listOf(Transfer) } } }, async (req) => ({ items: (await db.query(sql`select * from transfers where user_id = ${req.actor.userId} order by created_at desc limit 100`)) as z.infer<typeof Transfer>[] }));
  app.get('/transfers/:id', { schema: { tags: ['transfers'], params: S.IdParam, response: { 200: Transfer } } }, async (req) => (await transfer(req.actor.userId, req.params.id)) as z.infer<typeof Transfer>);
  app.post('/imports', {
    schema: { tags: ['transfers'], summary: 'Import poznámek z Evernote (ENEX)', description: 'Soubor nejdřív nahraj přes `/files` nebo `/uploads`. `result` obsahuje počty a seznam položek, které se nepovedly.',
      body: z.object({ file_id: S.Id, notebook_id: S.Id.optional(), new_notebook_title: z.string().min(1).max(200).optional() }), response: { 201: Transfer } },
  }, async (req, reply) => {
    const file = await getObject(db, req.actor, req.body.file_id, 'file');
    if (!/\.enex$/i.test(file.filename)) throw invalid('Podporovaný je soubor .enex z aplikace Evernote.');
    const row = await transaction(async (tx) => {
      let notebook = req.body.notebook_id;
      if (notebook) await lockObject(tx, req.actor, notebook, EDIT, 'notebook');
      else notebook = (await createObject(tx, req.actor, { object_type: 'notebook', workspace_id: file.workspace_id, title: req.body.new_notebook_title ?? file.filename.replace(/\.enex$/i, '') })).id;
      const t = (await tx.one(sql`insert into transfers (user_id, direction, format, params) values (${req.actor.userId}, 'import', 'enex', ${json({ file_id: file.id, notebook_id: notebook })}::jsonb) returning *`))!;
      await enqueue(tx, 'import_enex', { transfer_id: t.id }, { maxAttempts: 1 });
      return t;
    });
    reply.code(201);
    return row as z.infer<typeof Transfer>;
  });
  app.post('/exports', {
    schema: { tags: ['transfers'], summary: 'Export poznámek a příloh do ZIP', body: z.object({ format: z.enum(['markdown', 'html', 'json', 'enex']), workspace_id: S.Id.optional(), notebook_id: S.Id.optional(), note_ids: z.array(S.Id).max(5000).optional() }), response: { 201: Transfer } },
  }, async (req, reply) => {
    const { format, ...params } = req.body;
    const row = await transaction(async (tx) => {
      const t = (await tx.one(sql`insert into transfers (user_id, direction, format, params) values (${req.actor.userId}, 'export', ${format}, ${json(params)}::jsonb) returning *`))!;
      await enqueue(tx, 'export', { transfer_id: t.id }, { maxAttempts: 2 });
      return t;
    });
    reply.code(201);
    return row as z.infer<typeof Transfer>;
  });
  app.get('/exports/:id/download', { schema: { tags: ['transfers'], params: S.IdParam } }, async (req, reply) => {
    const t = await transfer(req.actor.userId, req.params.id);
    if (t.direction !== 'export' || t.status !== 'done' || !t.file_path) throw notFound('Export není připravený nebo už vypršel.');
    const { size } = await stat(t.file_path);
    return reply.header('content-type', 'application/zip').header('content-length', size).header('content-disposition', `attachment; filename="orca-note-${t.created_at.slice(0, 10)}.zip"`).send(createReadStream(t.file_path));
  });
}
