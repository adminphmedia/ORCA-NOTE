import { stat } from 'node:fs/promises';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { Throttle } from '../auth.ts';
import { config } from '../config.ts';
import { db, sql, transaction, type Row } from '../db.ts';
import { ApiError, invalid, notFound } from '../errors.ts';
import { sendBlob } from '../files.ts';
import { decrypt, encrypt, hashPassword, hashToken, newToken, sign, unsign, verifyPassword } from '../lib/crypto.ts';
import { toHtml } from '../lib/richtext.ts';
import { audit, canRead, getObject, loadObjects, lockObject, MANAGE } from '../objects.ts';
import * as S from '../schemas.ts';
import { blobPath } from '../storage.ts';
import { accessChanged } from './content.ts';

const Share = z.object({
  id: S.Id, object_type: z.enum(['note', 'notebook']), object_id: S.Id, object_title: z.string(),
  target: z.union([z.object({ kind: z.literal('user'), user_id: S.Id, display_name: z.string(), email: z.string() }), z.object({ kind: z.literal('link'), url: z.string(), has_password: z.boolean() })]),
  permission: z.enum(['view', 'edit']), expires_at: z.string().nullable(), created_at: z.string(), created_by: S.Id, last_used_at: z.string().nullable(), use_count: z.number().int(),
});

const show = (r: Row): z.infer<typeof Share> => ({
  id: r.id, object_type: r.object_type, object_id: r.object_id, object_title: r.title,
  target: r.kind === 'user' ? { kind: 'user', user_id: r.user_id, display_name: r.name, email: r.email } : { kind: 'link', url: `${config.publicUrl}/s/${decrypt(r.token_enc)}`, has_password: !!r.password_hash },
  permission: r.role === 'editor' ? 'edit' : 'view', expires_at: r.expires_at, created_at: r.created_at, created_by: r.created_by, last_used_at: r.last_used_at, use_count: r.use_count,
});
const select = sql`select s.*, o.object_type, o.title, u.name, u.email from shares s join objects o on o.id = s.object_id left join users u on u.id = s.user_id`;

export function shareRoutes(app: App): void {
  const tags = ['shares'];
  app.get('/objects/:id/shares', { schema: { tags, params: S.IdParam, response: { 200: S.listOf(Share) } } }, async (req) => {
    const o = await getObject(db, req.actor, req.params.id, ['note', 'notebook']);
    if (o.access !== 'manage') return { items: [] };
    return { items: (await db.query(sql`${select} where s.object_id = ${req.params.id} order by s.created_at`)).map(show) };
  });
  app.post('/objects/:id/shares', {
    schema: { tags, summary: 'Nasdílí poznámku nebo zápisník uživateli, nebo vytvoří odkaz pro čtení', params: S.IdParam,
      body: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('user'), user_id: S.Id, permission: z.enum(['view', 'edit']).default('view'), expires_at: S.IsoDate.nullable().optional() }),
        z.object({ kind: z.literal('link'), password: z.string().min(4).max(256).optional(), expires_at: S.IsoDate.nullable().optional() }),
      ]), response: { 201: Share } },
  }, async (req, reply) => {
    const b = req.body;
    const id = await transaction(async (tx) => {
      const o = await lockObject(tx, req.actor, req.params.id, MANAGE, ['note', 'notebook']);
      if (b.kind === 'link') {
        const token = newToken();
        const row = await tx.one(sql`insert into shares (object_id, kind, token_hash, token_enc, password_hash, expires_at, created_by)
          values (${o.id}, 'link', ${hashToken(token)}, ${encrypt(token)}, ${b.password ? await hashPassword(b.password) : null}, ${b.expires_at ?? null}, ${req.actor.userId}) returning id`);
        await audit(tx, req.actor, 'share.link_created', o.id);
        return row!.id as string;
      }
      if (b.user_id === req.actor.userId) throw invalid('Sám sobě sdílet nemusíš.');
      if (!(await tx.one(sql`select 1 from users where id = ${b.user_id} and status = 'active'`))) throw notFound('Uživatel neexistuje.');
      const row = await tx.one(sql`insert into shares (object_id, kind, user_id, role, expires_at, created_by) values (${o.id}, 'user', ${b.user_id}, ${b.permission === 'edit' ? 'editor' : 'viewer'}, ${b.expires_at ?? null}, ${req.actor.userId})
        on conflict (object_id, user_id) do update set role = excluded.role, expires_at = excluded.expires_at returning id`);
      await accessChanged(tx, req.actor, o, b.user_id);
      await tx.run(sql`insert into notifications (user_id, kind, title, object_id) values (${b.user_id}, 'share', ${`Někdo s tebou sdílí: ${o.title || 'Bez názvu'}`}, ${o.id})`);
      await audit(tx, req.actor, 'share.user_added', o.id, { user_id: b.user_id });
      return row!.id as string;
    });
    reply.code(201);
    return show((await db.one(sql`${select} where s.id = ${id}`))!);
  });
  app.delete('/shares/:id', { schema: { tags, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await transaction(async (tx) => {
      const s = await tx.one(sql`select * from shares where id = ${req.params.id}`);
      if (!s) throw notFound();
      // The recipient may leave a share on their own.
      const o = await lockObject(tx, req.actor, s.object_id, s.user_id === req.actor.userId ? 1 : MANAGE);
      await tx.run(sql`delete from shares where id = ${s.id}`);
      if (s.user_id) await accessChanged(tx, req.actor, o, s.user_id);
      await audit(tx, req.actor, 'share.removed', s.object_id, { user_id: s.user_id });
    });
    return S.ok;
  });
  app.get('/shared-with-me', { schema: { tags, response: { 200: S.listOf(S.AnyObject) } } }, async (req) => ({
    items: (await loadObjects(db, req.actor, { where: sql`o.state = 'active' and exists (select 1 from shares s where s.object_id = o.id and s.user_id = ${req.actor.userId} and (s.expires_at is null or s.expires_at > now()))`, order: sql`o.updated_at desc`, limit: 500 })) as never,
  }));
  app.get('/shared-by-me', { schema: { tags, response: { 200: S.listOf(Share) } } }, async (req) => ({
    items: (await db.query(sql`${select} where s.created_by = ${req.actor.userId} and ${canRead(req.actor)} and o.state <> 'deleted' order by s.created_at desc`)).map(show),
  }));

  // ------------------------------------------------------------- public page
  const guesses = new Throttle(10, 15 * 60_000);
  const open = async (req: FastifyRequest, token: string): Promise<Row> => {
    const s = await db.one(sql`select s.*, o.object_type from shares s join objects o on o.id = s.object_id where s.token_hash = ${hashToken(token)} and s.kind = 'link'
      and (s.expires_at is null or s.expires_at > now()) and o.state in ('active','archived')`);
    if (!s) throw notFound('Odkaz neplatí nebo vypršel.');
    if (s.password_hash) {
      const given = req.headers['x-share-password'];
      if (typeof given !== 'string') throw new ApiError(401, 'password_required', 'Odkaz je chráněný heslem.');
      guesses.check(s.id);
      if (!(await verifyPassword(s.password_hash, decodeURIComponent(given)))) {
        guesses.fail(s.id);
        throw new ApiError(401, 'password_required', 'Heslo nesouhlasí.');
      }
    }
    return s;
  };
  const Public = z.object({ kind: z.enum(['note', 'notebook']), title: z.string(), updated_at: z.string(), html: z.string().nullable(), notes: z.array(z.object({ id: S.Id, title: z.string(), updated_at: z.string() })) });
  const publicRoute = { auth: 'none' as const, rateLimit: { max: 120, timeWindow: '1 minute' } };

  app.get('/public/shares/:token', {
    config: publicRoute,
    schema: { tags: ['public'], summary: 'Veřejná podoba sdílené poznámky nebo zápisníku', description: 'Heslo se posílá v hlavičce `X-Share-Password` (URL kódování). U zápisníku vybere poznámku parametr `note_id`.', params: z.object({ token: z.string() }), querystring: z.object({ note_id: S.Id.optional() }), response: { 200: Public } },
  }, async (req, reply) => {
    const s = await open(req, req.params.token);
    reply.header('x-robots-tag', 'noindex, nofollow');
    await db.run(sql`update shares set last_used_at = now(), use_count = use_count + 1 where id = ${s.id}`);
    const noteId = s.object_type === 'note' ? s.object_id : req.query.note_id;
    const own = (await db.one(sql`select title, updated_at from objects where id = ${s.object_id}`))!;
    const notes = s.object_type === 'notebook' ? await db.query(sql`select id, title, updated_at from objects where notebook_id = ${s.object_id} and object_type = 'note' and state = 'active' order by updated_at desc limit 2000`) : [];
    if (!noteId) return { kind: 'notebook' as const, title: own.title, updated_at: own.updated_at, html: null, notes: notes as never };
    const note = await db.one(sql`select o.title, o.updated_at, c.content_json from objects o join contents c on c.object_id = o.id where o.id = ${noteId} and o.object_type = 'note' and o.state in ('active','archived') and (o.id = ${s.object_id} or o.notebook_id = ${s.object_id})`);
    if (!note) throw notFound();
    const files = new Set((await db.query(sql`select id from objects where parent_id = ${noteId} and object_type = 'file' and state = 'active'`)).map((f) => f.id));
    const html = toHtml(note.content_json, { fileUrl: (id) => (files.has(id) ? `/api/v1/public/files/${sign({ k: 'pub', s: s.id, o: id, e: Date.now() + 3_600_000 })}` : undefined) });
    return { kind: s.object_type as 'note' | 'notebook', title: note.title, updated_at: note.updated_at, html, notes: notes as never };
  });
  app.get('/public/files/:token', { config: publicRoute, schema: { tags: ['public'], params: z.object({ token: z.string() }) } }, async (req, reply) => {
    const t = unsign<{ k: string; s: string; o: string; e: number }>(req.params.token);
    if (!t || t.k !== 'pub' || t.e < Date.now()) throw notFound('Odkaz vypršel.');
    const f = await db.one(sql`select f.* from shares s join objects o on o.id = ${t.o} and o.state = 'active' join files f on f.object_id = o.id and f.current
      where s.id = ${t.s} and (s.expires_at is null or s.expires_at > now()) and (s.object_id = any (o.ancestor_ids) or s.object_id = o.notebook_id)`);
    if (!f) throw notFound();
    await stat(blobPath(f.sha256));
    return sendBlob(req, reply, f as never, true);
  });
}
