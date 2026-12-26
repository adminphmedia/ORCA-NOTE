import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { z } from 'zod';
import type { App } from '../app.ts';
import { config } from '../config.ts';
import { db, json, sql, transaction, type Row } from '../db.ts';
import { ApiError, invalid } from '../errors.ts';
import { decodeCursor, encodeCursor, head, readChanges } from '../journal.ts';
import { sign, unsign } from '../lib/crypto.ts';
import { createObject, getObject, loadObjects, setState, updateObject, type ObjectInput } from '../objects.ts';
import * as S from '../schemas.ts';

const SYNC_TYPES = ['notebook_stack', 'notebook', 'note', 'template', 'tag', 'task', 'project', 'contact', 'asset', 'meeting', 'transcript'] as const;

export function syncRoutes(app: App): void {
  const tags = ['sync'];
  const audience = (userId: string) => `user:${userId}`;

  app.get('/sync/snapshot', {
    schema: { tags, summary: 'Všechna data dostupná uživateli, po stránkách', description: 'První spuštění aplikace a stav po chybě 410. Na poslední stránce je `next_page` null a `cursor` se uloží pro `/sync/changes`.',
      querystring: z.object({ page: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      response: { 200: z.object({ items: z.array(S.AnyObject), next_page: z.string().nullable(), cursor: z.string() }) } },
  }, async (req) => {
    const state = req.query.page ? unsign<{ after: string; cursor: string }>(req.query.page) : { after: '00000000-0000-0000-0000-000000000000', cursor: encodeCursor(audience(req.actor.userId), await head()) };
    if (!state) throw invalid('Neplatná stránka.');
    const items = await loadObjects(db, req.actor, { where: sql`o.id > ${state.after}`, order: sql`o.id`, limit: req.query.limit, content: true });
    return { items: items as never, next_page: items.length === req.query.limit ? sign({ after: items.at(-1)!.id, cursor: state.cursor }) : null, cursor: state.cursor };
  });

  app.get('/sync/changes', {
    schema: { tags, summary: 'Změny od posledního ukazatele', description: 'Vrací aktuální podobu změněných položek. `removed` jsou ID, která má klient smazat (smazaná, nebo už bez přístupu). Chyba 410 `cursor_expired` znamená načíst nový snímek.',
      querystring: z.object({ cursor: z.string(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      response: { 200: z.object({ items: z.array(S.AnyObject), removed: z.array(S.Id), next_cursor: z.string(), has_more: z.boolean() }) } },
  }, async (req) => {
    const from = await decodeCursor(audience(req.actor.userId), req.query.cursor);
    const { rows, last, more } = await readChanges(from.sequence, req.query.limit, req.actor);
    const ids = [...new Set(rows.map((r) => r.object_id))];
    const items = ids.length ? await loadObjects(db, req.actor, { where: sql`o.id = any (${ids})`, content: true }) : [];
    const seen = new Set(items.map((i) => i.id));
    const removed = [...new Set(rows.filter((r) => !seen.has(r.object_id) && (r.aspects.includes('state') || r.aspects.includes('access'))).map((r) => r.object_id))];
    return { items: items as never, removed, next_cursor: encodeCursor(audience(req.actor.userId), { epoch: from.epoch, sequence: last }), has_more: more };
  });

  const Op = z.discriminatedUnion('op', [
    z.object({ op: z.literal('create'), op_id: S.Id, id: S.Id, object_type: z.enum(SYNC_TYPES), fields: z.record(z.string(), z.unknown()) }),
    z.object({ op: z.literal('update'), op_id: S.Id, id: S.Id, base_revision: z.number().int(), fields: z.record(z.string(), z.unknown()) }),
    z.object({ op: z.literal('state'), op_id: S.Id, id: S.Id, state: z.enum(['active', 'archived', 'trashed', 'deleted']) }),
  ]);
  const Result = z.object({ op_id: S.Id, status: z.enum(['ok', 'conflict_copy', 'rejected']), id: S.Id, revision: z.number().int().nullable(), copy_id: S.Id.nullable(), error: z.object({ code: z.string(), message: z.string() }).nullable() });

  const HEADER_KEYS = ['title', 'tag_ids', 'project_ids', 'knowledge_policy', 'ai_processing_policy', 'workspace_id', 'notebook_id', 'parent_id', 'content_json'];
  const parse = (type: (typeof SYNC_TYPES)[number], fields: Row) => {
    const common: Row = {};
    const own: Row = {};
    for (const [k, v] of Object.entries(fields)) (HEADER_KEYS.includes(k) ? common : own)[k] = v;
    const shape = z.object({ title: z.string().max(1000), tag_ids: z.array(S.Id), project_ids: z.array(S.Id), knowledge_policy: S.Knowledge.nullable(), ai_processing_policy: S.AiPolicy.nullable(), workspace_id: S.Id, notebook_id: S.Id.nullable(), parent_id: S.Id.nullable(), content_json: S.Doc }).partial();
    const head = shape.safeParse(common);
    const schema: z.ZodObject = S.DATA[type];
    const data = schema.partial().extend(type === 'task' ? { completed_at: S.IsoDate.nullable().optional() } : {}).safeParse(own);
    if (!head.success || !data.success) throw invalid('Některé údaje nejsou vyplněné správně.');
    return { ...head.data, data: data.data as Row };
  };

  app.post('/sync/push', {
    schema: { tags, summary: 'Odešle změny vytvořené bez připojení', description: 'Každá operace má trvalé `op_id`, takže se dá bezpečně zopakovat. Když poznámku mezitím změnil někdo jiný, vznikne její kopie se jménem zařízení (`conflict_copy`) a nic se neztratí.',
      body: z.object({ operations: z.array(Op).min(1).max(200) }), response: { 200: z.object({ results: z.array(Result) }) } },
  }, async (req) => {
    const results: z.infer<typeof Result>[] = [];
    for (const op of req.body.operations) {
      const base = { op_id: op.op_id, id: op.id, revision: null, copy_id: null, error: null };
      try {
        results.push(await transaction(async (tx) => {
          await tx.run(sql`select pg_advisory_xact_lock(hashtextextended(${`${req.actor.userId}:${op.op_id}`}, 0))`);
          const done = await tx.one(sql`select result from sync_ops where user_id = ${req.actor.userId} and op_id = ${op.op_id}`);
          if (done) return done.result;
          let result: z.infer<typeof Result>;
          if (op.op === 'state') {
            await setState(tx, req.actor, op.id, op.state, [...SYNC_TYPES, 'file']);
            result = { ...base, status: 'ok' };
          } else if (op.op === 'create') {
            const o = await createObject(tx, req.actor, { ...parse(op.object_type, op.fields), id: op.id, object_type: op.object_type } as ObjectInput);
            result = { ...base, status: 'ok', revision: o.revision };
          } else {
            const now = await tx.one(sql`select object_type, revision from objects where id = ${op.id}`);
            const type = now?.object_type as (typeof SYNC_TYPES)[number];
            const fields = parse(SYNC_TYPES.includes(type) ? type : 'note', op.fields);
            if (type === 'note' && fields.content_json && now!.revision !== op.base_revision) {
              const src = await getObject(tx, req.actor, op.id, 'note');
              const day = new Date().toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' });
              const copy = await createObject(tx, req.actor, {
                id: randomUUID(), object_type: 'note', notebook_id: src.access === 'read' ? undefined : src.notebook_id, workspace_id: undefined,
                title: `${fields.title ?? src.title} (konflikt, ${req.session.name ?? 'web'}, ${day})`, content_json: fields.content_json, tag_ids: src.access === 'read' ? [] : src.tag_ids,
              });
              result = { ...base, status: 'conflict_copy', revision: src.revision, copy_id: copy.id };
            } else {
              const o = await updateObject(tx, req.actor, op.id, fields as never);
              result = { ...base, status: 'ok', revision: o.revision };
            }
          }
          await tx.run(sql`insert into sync_ops (user_id, op_id, result) values (${req.actor.userId}, ${op.op_id}, ${json(result)}::jsonb)`);
          return result;
        }));
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        results.push({ ...base, status: 'rejected', error: { code: err.code, message: err.message } });
      }
    }
    return { results };
  });

  // ------------------------------------------------------------- live hints
  const listeners = new Set<() => void>();
  let client: pg.Client | undefined;
  let closed = false;
  const listen = async () => {
    if (closed || process.env.ORCA_OPENAPI_ONLY) return;
    const c = new pg.Client({ connectionString: config.databaseUrl });
    client = c;
    c.on('notification', () => listeners.forEach((l) => l()));
    c.on('error', () => { if (client === c) { client = undefined; setTimeout(() => void listen().catch(() => {}), 2000).unref(); } });
    await c.connect();
    await c.query('listen orca_changes');
  };
  app.addHook('onReady', listen);
  app.addHook('onClose', async () => { closed = true; await client?.end().catch(() => {}); });

  app.get('/events', { schema: { tags, summary: 'Živé upozornění na změny (Server-Sent Events)', description: 'Posílá jen událost `changed` bez obsahu. Klient si pak data načte přes `/sync/changes` nebo obnoví zobrazení.' } }, (req, reply) => {
    reply.hijack();
    const origin = req.headers.origin;
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...(origin && config.allowedOrigins.includes(origin) ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {}) });
    reply.raw.write('retry: 5000\n\n');
    let timer: NodeJS.Timeout | undefined;
    const send = () => { timer ??= setTimeout(() => { timer = undefined; reply.raw.write('event: changed\ndata: {}\n\n'); }, 300); };
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    // A stream must not outlive the session that opened it.
    const limit = setTimeout(() => reply.raw.end(), 10 * 60_000);
    listeners.add(send);
    req.raw.on('close', () => { listeners.delete(send); clearInterval(ping); clearTimeout(limit); clearTimeout(timer); });
  });
}
