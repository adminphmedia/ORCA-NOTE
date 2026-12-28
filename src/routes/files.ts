import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { App } from '../app.ts';
import { config } from '../config.ts';
import { db, json, sql, transaction, type Row } from '../db.ts';
import { ApiError, invalid, notFound } from '../errors.ts';
import { createFile, enqueue, mimeFor, replaceFile, sendBlob, type NewFile } from '../files.ts';
import { sign, unsign } from '../lib/crypto.ts';
import { canRead, EDIT, getObject, lockObject, page, setState, updateObject } from '../objects.ts';
import * as S from '../schemas.ts';
import { adopt, blobPath, receive, tmpDir } from '../storage.ts';
import { checkQuota } from '../users.ts';
import { listFilters } from './content.ts';

const Meta = z.object({
  id: S.Id.optional(), title: z.string().max(1000).optional(), parent_id: S.Id.optional().describe('Poznámka nebo jiná položka, ke které soubor patří'),
  notebook_id: S.Id.optional(), workspace_id: S.Id.optional(), tag_ids: z.array(S.Id).max(200).optional(), replace_file_id: S.Id.optional().describe('Nahraje novou verzi existujícího souboru'),
});

export function fileRoutes(app: App): void {
  const tags = ['files'];
  const show = async (actor: Parameters<typeof getObject>[1], id: string) => (await getObject(db, actor, id, 'file')) as never;

  /** Checks rights before the bytes arrive, so a refused upload does not fill the disk. */
  const precheck = async (actor: Parameters<typeof getObject>[1], meta: z.infer<typeof Meta>, size: number) => {
    if (actor.role === 'guest') throw new ApiError(403, 'forbidden', 'Host nemůže nahrávat soubory.');
    await checkQuota(db, actor.userId, size);
    const target = meta.replace_file_id ?? meta.parent_id ?? meta.notebook_id ?? meta.workspace_id;
    if (target) await transaction((tx) => lockObject(tx, actor, target, EDIT));
  };
  const store = async (actor: Parameters<typeof getObject>[1], meta: z.infer<typeof Meta>, filename: string, mime: string, tmp: { path: string; size: number; sha256: string }): Promise<string> => {
    await checkQuota(db, actor.userId, tmp.size);
    return transaction(async (tx) => {
      const stored = await adopt(tx, tmp.path, tmp);
      const file = { filename, mime_type: mimeFor(filename, mime) };
      if (meta.replace_file_id) {
        await replaceFile(tx, actor, meta.replace_file_id, file, stored);
        return meta.replace_file_id;
      }
      return createFile(tx, actor, { ...(meta as Partial<NewFile>), ...file }, stored);
    });
  };

  app.get('/files', {
    schema: { tags, querystring: S.ListQuery.extend({ notebook_id: S.Id.optional(), mime: z.string().max(100).optional().describe('Začátek typu, například image/'), min_size: z.coerce.number().optional(), unattached: S.Bool.optional(), processing: z.enum(['none', 'queued', 'done', 'failed']).optional(), owner_id: S.Id.optional() }), response: { 200: S.pageOf(S.FileItem) } },
  }, async (req) => {
    const q = req.query;
    const filters = listFilters('file', q);
    // page() selects ids from objects alone, so file columns need a subquery.
    const file = (condition: ReturnType<typeof sql>) => filters.push(sql`exists (select 1 from files f where f.object_id = o.id and f.current and ${condition})`);
    if (q.mime) file(sql`starts_with(f.mime_type, ${q.mime})`);
    if (q.min_size) file(sql`f.size >= ${q.min_size}`);
    if (q.owner_id) filters.push(sql`o.owner_id = ${q.owner_id}`);
    if (q.unattached !== undefined) filters.push(sql`(o.parent_id is null) = ${q.unattached}`);
    if (q.processing) file(sql`f.text_status = ${q.processing === 'queued' ? 'pending' : q.processing}`);
    return (await page(db, req.actor, { filters, sort: q.sort, direction: q.direction, cursor: q.cursor, limit: q.limit })) as never;
  });

  app.get('/files/usage', {
    schema: { tags, summary: 'Přehled vlastního místa', response: { 200: z.object({ used_bytes: z.number(), quota_bytes: z.number().nullable(), trashed_bytes: z.number(), unattached_bytes: z.number(), by_type: z.array(z.object({ type: z.string(), count: z.number(), bytes: z.number() })), largest: z.array(S.FileItem) }) } },
  }, async (req) => {
    const u = req.actor.userId;
    const own = sql`from files f join objects o on o.id = f.object_id where o.owner_id = ${u}`;
    const total = (await db.one(sql`select coalesce(sum(f.size), 0)::bigint as used_bytes, coalesce(sum(f.size) filter (where o.state = 'trashed'), 0)::bigint as trashed_bytes,
      coalesce(sum(f.size) filter (where o.parent_id is null and o.state = 'active'), 0)::bigint as unattached_bytes, (select quota_bytes from users where id = ${u}) as quota_bytes ${own}`))!;
    const by_type = await db.query(sql`select split_part(f.mime_type, '/', 1) as type, count(*) as count, sum(f.size)::bigint as bytes ${own} group by 1 order by 3 desc`);
    const ids = (await db.query(sql`select o.id ${own} and f.current and o.state = 'active' order by f.size desc limit 20`)).map((r) => r.id);
    const largest = (await page(db, req.actor, { filters: [sql`o.id = any (${ids})`], limit: 20 })).items.sort((a, b) => b.size_bytes - a.size_bytes);
    return { ...total, by_type, largest } as never;
  });

  app.post('/files', {
    config: { scopes: ['capture'] },
    schema: { tags, summary: 'Nahraje soubor najednou (multipart/form-data, pole `file`)', description: 'Údaje o umístění jsou v adrese. Větší soubory než 80 MB nahrávej po částech přes `/uploads`.', querystring: Meta.extend({ tag_ids: z.undefined() }).omit({ tag_ids: true }), consumes: ['multipart/form-data'], response: { 201: S.FileDetail } },
  }, async (req, reply) => {
    await precheck(req.actor, req.query, 0);
    const part = await req.file();
    if (!part) throw invalid('Chybí soubor.');
    const tmp = await receive(part.file);
    try {
      const id = await store(req.actor, req.query, part.filename, part.mimetype, tmp);
      reply.code(201);
      return await show(req.actor, id);
    } finally {
      await rm(tmp.path, { force: true });
    }
  });

  // ------------------------------------------------------------- resumable upload
  const Upload = z.object({ id: S.Id, size_bytes: z.number(), received_bytes: z.number(), file: S.FileDetail.optional() });
  const partPath = (id: string) => join(tmpDir(), `upload-${id}`);
  const upload = async (userId: string, id: string) => {
    const u = await db.one(sql`select * from uploads where id = ${id} and user_id = ${userId}`);
    if (!u) throw notFound('Nahrávání neexistuje nebo vypršelo.');
    return { ...u, received: await stat(partPath(id)).then((s) => s.size, () => 0) } as Row;
  };
  app.post('/uploads', { schema: { tags, summary: 'Začne nahrávání po částech', body: Meta.extend({ filename: z.string().min(1).max(250), mime_type: z.string().max(200).optional(), size_bytes: z.number().int().min(1) }), response: { 201: Upload } } }, async (req, reply) => {
    const { size_bytes, ...data } = req.body;
    if (size_bytes > config.maxFileBytes) throw new ApiError(413, 'quota_exceeded', 'Soubor je větší, než server povoluje.');
    await precheck(req.actor, data, size_bytes);
    const row = (await db.one(sql`insert into uploads (user_id, size, data) values (${req.actor.userId}, ${size_bytes}, ${json(data)}::jsonb) returning id`))!;
    reply.code(201);
    return { id: row.id, size_bytes, received_bytes: 0 };
  });
  app.get('/uploads/:id', { schema: { tags, params: S.IdParam, response: { 200: Upload } } }, async (req) => {
    const u = await upload(req.actor.userId, req.params.id);
    return { id: u.id, size_bytes: u.size, received_bytes: u.received };
  });
  const busy = new Set<string>();
  app.register(async (raw) => {
    raw.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    raw.put('/uploads/:id', {
      bodyLimit: config.maxFileBytes,
      schema: { tags, summary: 'Pošle další část (application/octet-stream)', description: 'Část začíná na `offset`, který se musí rovnat `received_bytes`. Doporučená velikost části je 8 MB. Poslední část vrátí hotový `file`.', params: S.IdParam, querystring: z.object({ offset: z.coerce.number().int().min(0) }), response: { 200: Upload } },
    }, async (req) => {
      const { id } = req.params as { id: string };
      const { offset } = req.query as { offset: number };
      if (busy.has(id)) throw new ApiError(409, 'upload_busy', 'Jiná část se právě nahrává.');
      busy.add(id);
      try {
        const u = await upload(req.actor.userId, id);
        if (offset !== u.received) throw new ApiError(409, 'offset_mismatch', 'Část nenavazuje na přijatá data.', { received_bytes: u.received });
        let size = offset;
        await pipeline(req.body as NodeJS.ReadableStream, async function* (src) {
          for await (const chunk of src) {
            size += (chunk as Buffer).length;
            if (size > u.size) throw invalid('Dat je víc, než bylo ohlášeno.');
            yield chunk;
          }
        }, createWriteStream(partPath(id), { flags: 'a', mode: 0o640 }));
        if (size < u.size) return { id, size_bytes: u.size, received_bytes: size } as never;
        const tmp = await receive(createReadStream(partPath(id)));
        try {
          const fileId = await store(req.actor, u.data, u.data.filename, u.data.mime_type, tmp);
          await db.run(sql`delete from uploads where id = ${id}`);
          await rm(partPath(id), { force: true });
          return { id, size_bytes: u.size, received_bytes: size, file: await show(req.actor, fileId) } as never;
        } finally {
          await rm(tmp.path, { force: true });
        }
      } finally {
        busy.delete(id);
      }
    });
  });

  // ------------------------------------------------------------- one file
  app.get('/files/:id', { schema: { tags, params: S.IdParam, response: { 200: S.FileDetail } } }, (req) => show(req.actor, req.params.id));
  app.patch('/files/:id', { schema: { tags, params: S.IdParam, body: S.CommonPatch.extend({ parent_id: S.Id.nullable().optional(), notebook_id: S.Id.optional() }), response: { 200: S.FileDetail } } }, async (req) => {
    await transaction((tx) => updateObject(tx, req.actor, req.params.id, req.body, 'file'));
    return show(req.actor, req.params.id);
  });
  app.delete('/files/:id', { schema: { tags, params: S.IdParam, querystring: z.object({ permanent: S.Bool.optional() }), response: { 200: S.Ok } } }, async (req) => {
    await transaction((tx) => setState(tx, req.actor, req.params.id, req.query.permanent ? 'deleted' : 'trashed', 'file'));
    return S.ok;
  });

  const blob = async (actor: Parameters<typeof getObject>[1], id: string, version?: number) => {
    const f = await db.one(sql`select f.* from files f join objects o on o.id = f.object_id where o.id = ${id} and o.state <> 'deleted' and ${canRead(actor)} and ${version ? sql`f.version = ${version}` : sql`f.current`}`);
    if (!f) throw notFound();
    return f as Row & { sha256: string; size: number; filename: string; mime_type: string };
  };
  app.get('/files/:id/content', { schema: { tags, summary: 'Originální soubor, podporuje Range', params: S.IdParam, querystring: z.object({ version: z.coerce.number().int().optional(), inline: S.Bool.optional() }) } }, async (req, reply) =>
    sendBlob(req, reply, await blob(req.actor, req.params.id, req.query.version), !!req.query.inline));
  app.get('/files/:id/thumbnail', { schema: { tags, params: S.IdParam } }, async (req, reply) => {
    const f = await blob(req.actor, req.params.id);
    if (!f.thumb_sha256) throw notFound('Náhled není k dispozici.');
    const { size } = await stat(blobPath(f.thumb_sha256));
    return sendBlob(req, reply, { sha256: f.thumb_sha256, size, filename: 'nahled.webp', mime_type: 'image/webp' }, true);
  });
  app.post('/files/:id/link', { schema: { tags, summary: 'Dočasný odkaz ke stažení (10 minut)', params: S.IdParam, response: { 200: z.object({ url: z.string(), expires_at: z.string() }) } } }, async (req) => {
    const f = await blob(req.actor, req.params.id);
    const until = Date.now() + 600_000;
    return { url: `${config.publicUrl}/api/v1/download/${sign({ k: 'dl', o: req.params.id, v: f.version, u: req.actor.userId, e: until })}`, expires_at: new Date(until).toISOString() };
  });
  app.get('/download/:token', { config: { auth: 'none' }, schema: { tags, params: z.object({ token: z.string() }) } }, async (req, reply) => {
    const t = unsign<{ k: string; o: string; v: number; u: string; e: number }>(req.params.token);
    if (!t || t.k !== 'dl' || t.e < Date.now()) throw notFound('Odkaz vypršel.');
    if (!(await db.one(sql`select 1 from users where id = ${t.u} and status = 'active'`))) throw notFound('Odkaz vypršel.');
    return sendBlob(req, reply, await blob({ userId: t.u, role: 'user' }, t.o, t.v), false);
  });
  const FileVersion = z.object({ version: z.number().int(), filename: z.string(), size_bytes: z.number(), sha256: z.string(), current: z.boolean(), created_at: z.string(), created_by: S.Id.nullable() });
  app.get('/files/:id/versions', { schema: { tags, params: S.IdParam, response: { 200: S.listOf(FileVersion) } } }, async (req) => {
    await blob(req.actor, req.params.id);
    return { items: (await db.query(sql`select version, filename, size as size_bytes, sha256, current, created_at, created_by from files where object_id = ${req.params.id} order by version desc`)) as z.infer<typeof FileVersion>[] };
  });
  app.post('/files/:id/reprocess', { schema: { tags, summary: 'Znovu vytěží text ze souboru', params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await transaction(async (tx) => {
      await lockObject(tx, req.actor, req.params.id, EDIT, 'file');
      const f = (await tx.one(sql`update files set text_status = 'pending', text_error = null where object_id = ${req.params.id} and current returning version`))!;
      await enqueue(tx, 'process_file', { object_id: req.params.id, version: f.version }, { maxAttempts: 3 });
    });
    return S.ok;
  });
}
