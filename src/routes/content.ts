import { z } from 'zod';
import type { App } from '../app.ts';
import { db, json, sql, transaction, type Row, type Sql } from '../db.ts';
import { forbidden, invalid, notFound } from '../errors.ts';
import { fromHtml, type Node } from '../lib/richtext.ts';
import {
  audit, canRead, copyFile, createObject, EDIT, ensureTags, getObject, journal, journalDescendants, loadObjects, lockObject, MANAGE, OWNER, page, publicType, setState, updateObject,
  type ObjectInput, type ObjectPatch, type ObjectType,
} from '../objects.ts';
import * as S from '../schemas.ts';
import { createWorkspace } from '../users.ts';

const PATH = {
  notebook_stack: 'notebook-stacks', notebook: 'notebooks', note: 'notes', template: 'templates', tag: 'tags', task: 'tasks',
  project: 'projects', contact: 'contacts', asset: 'assets', meeting: 'meetings', transcript: 'transcripts',
} as const;
type CrudType = keyof typeof PATH;

export const listFilters = (type: ObjectType, q: z.infer<typeof S.ListQuery> & Row): Sql[] => {
  const f = [sql`o.object_type = ${type}`, sql`o.state = ${q.state}`];
  if (q.workspace_id) f.push(sql`o.workspace_id = ${q.workspace_id}`);
  if (q.notebook_id) f.push(sql`o.notebook_id = ${q.notebook_id}`);
  if (q.parent_id) f.push(sql`o.parent_id = ${q.parent_id}`);
  // A tag also covers the tags nested below it.
  if (q.tag_id) f.push(sql`exists (select 1 from links l join objects t on t.id = l.to_id where l.from_id = o.id and l.kind = 'tag' and (t.id = ${q.tag_id} or t.ancestor_ids @> array[${q.tag_id}]::uuid[]))`);
  if (q.project_id) f.push(sql`exists (select 1 from links l where l.from_id = o.id and l.kind = 'project' and l.to_id = ${q.project_id})`);
  return f;
};

/** Splits a request body into common header fields and the type's own data. */
const split = (body: Row): ObjectPatch & { id?: string } => {
  const { id, base_revision, title, tag_ids, project_ids, knowledge_policy, ai_processing_policy, workspace_id, notebook_id, parent_id, content_json, ...data } = body;
  return { id, base_revision, title, tag_ids, project_ids, knowledge_policy, ai_processing_policy, workspace_id, notebook_id, parent_id, content_json, data: Object.keys(data).length ? data : undefined };
};

/** Next occurrence of a repeating task; months keep the day where it exists. */
export function nextDue(due: string, rule: string, now = new Date()): string {
  const freq = /FREQ=(\w+)/.exec(rule)![1];
  const step = Number(/INTERVAL=(\d+)/.exec(rule)?.[1] ?? 1);
  const start = new Date(due);
  for (let i = 1; ; i++) {
    const d = new Date(start);
    if (freq === 'DAILY') d.setUTCDate(d.getUTCDate() + step * i);
    else if (freq === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7 * step * i);
    else {
      const months = (freq === 'YEARLY' ? 12 : 1) * step * i;
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + months);
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      d.setUTCDate(Math.min(start.getUTCDate(), last));
    }
    if (d > now) return d.toISOString();
  }
}

export function contentRoutes(app: App): void {
  const itemSchema = (type: CrudType): { item: z.ZodType; full: z.ZodType } => {
    if (type === 'note') return { item: S.NoteItem, full: S.Note };
    if (type === 'template') return { item: S.TemplateItem, full: S.Template };
    if (type === 'notebook') return { item: S.Notebook, full: S.Notebook };
    const s = S.Header.extend((S.DATA[type] as z.ZodObject).partial().shape).extend({ object_type: z.literal(type), ...(type === 'task' ? { completed_at: z.string().nullable().optional(), note_id: S.Id.nullable().optional() } : {}) });
    return { item: s, full: s };
  };

  const crud = (type: CrudType) => {
    const path = `/${PATH[type]}`;
    const tags = [PATH[type]];
    const { item, full } = itemSchema(type);
    const inNotebook = type === 'note';
    const parents: Partial<Record<CrudType, true>> = { notebook: true, tag: true, task: true, transcript: true };
    const placeShape = { ...(inNotebook ? { notebook_id: S.Id.optional() } : {}), ...(parents[type] ? { parent_id: S.Id.nullable().optional() } : {}), workspace_id: S.Id.optional() };
    const contentShape = type === 'note' || type === 'template' ? { content_json: S.Doc.optional() } : {};
    const create = S.CommonCreate.extend(S.DATA[type].shape).extend(placeShape).extend(contentShape);
    const patch = S.CommonPatch.extend((S.DATA[type] as z.ZodObject).partial().shape).extend(placeShape).extend(contentShape);
    const query = S.ListQuery.extend({
      ...(inNotebook ? { notebook_id: S.Id.optional(), pinned: S.Bool.optional() } : {}),
      ...(type === 'task' ? { done: S.Bool.optional(), assignee_id: S.Id.optional(), due_before: S.IsoDate.optional(), due_after: S.IsoDate.optional(), note_id: S.Id.optional() } : {}),
      ...(type === 'asset' ? { barcode: z.string().max(500).optional() } : {}),
      ...(type === 'meeting' ? { starts_after: S.IsoDate.optional(), starts_before: S.IsoDate.optional() } : {}),
    });
    const countNotes = async (notebooks: Row[]) => {
      if (!notebooks.length) return;
      const counts = new Map((await db.query(sql`select notebook_id, count(*) as n from objects where notebook_id = any (${notebooks.map((i) => i.id)}) and object_type = 'note' and state = 'active' group by 1`)).map((r) => [r.notebook_id, r.n]));
      for (const i of notebooks) i.note_count = counts.get(i.id) ?? 0;
    };
    const show = (row: Row) => {
      if (type === 'task') row.note_id = row.parent_id;
      return row as never;
    };
    const showOne = async (row: Row) => {
      if (type === 'notebook') await countNotes([row]);
      return show(row);
    };

    app.get(path, { schema: { tags, querystring: query, response: { 200: S.pageOf(item) } } }, async (req) => {
      const q = req.query as Row & z.infer<typeof S.ListQuery>;
      const filters = listFilters(type, q);
      if (q.pinned !== undefined) filters.push(sql`coalesce((o.data->>'pinned')::boolean, false) = ${q.pinned}`);
      if (q.done !== undefined) filters.push(sql`coalesce((o.data->>'done')::boolean, false) = ${q.done}`);
      if (q.assignee_id) filters.push(sql`o.data->>'assignee_id' = ${q.assignee_id}`);
      if (q.note_id) filters.push(sql`o.parent_id = ${q.note_id}`);
      if (q.due_before) filters.push(sql`(o.data->>'due_at')::timestamptz < ${q.due_before}::timestamptz`);
      if (q.due_after) filters.push(sql`(o.data->>'due_at')::timestamptz >= ${q.due_after}::timestamptz`);
      if (q.starts_before) filters.push(sql`(o.data->>'starts_at')::timestamptz < ${q.starts_before}::timestamptz`);
      if (q.starts_after) filters.push(sql`(o.data->>'starts_at')::timestamptz >= ${q.starts_after}::timestamptz`);
      if (q.barcode) filters.push(sql`o.data->>'barcode' = ${q.barcode}`);
      const result = await page(db, req.actor, { filters, sort: q.sort, direction: q.direction, cursor: q.cursor, limit: q.limit });
      if (type === 'notebook') await countNotes(result.items);
      return { ...result, items: result.items.map(show) } as never;
    });

    app.post(path, { schema: { tags, body: create, response: { 201: full } } }, async (req, reply) => {
      const input = split(req.body as Row);
      if (type === 'task') input.data = { done: false, priority: 'normal', ...input.data };
      const id = await transaction(async (tx) => {
        const o = await createObject(tx, req.actor, { ...input, object_type: type } as ObjectInput);
        return o.id;
      });
      reply.code(201);
      return showOne(await getObject(db, req.actor, id));
    });

    app.get(`${path}/:id`, { schema: { tags, params: S.IdParam, response: { 200: full } } }, async (req) => showOne(await getObject(db, req.actor, (req.params as Row).id, type)));

    app.patch(`${path}/:id`, {
      schema: { tags, params: S.IdParam, body: patch, description: type === 'note' ? 'Změna obsahu musí poslat `base_revision`. Při střetu vrací 409 `revision_conflict`.' : undefined, response: { 200: full } },
    }, async (req) => {
      const { id } = req.params as Row;
      const input = split(req.body as Row);
      if (input.content_json !== undefined && input.base_revision === undefined) throw invalid('Změna obsahu musí obsahovat base_revision.');
      await transaction(async (tx) => {
        if (type === 'task' && input.data) await completeTask(tx, id, input);
        await updateObject(tx, req.actor, id, input, type);
      });
      return showOne(await getObject(db, req.actor, id));
    });

    app.delete(`${path}/:id`, {
      schema: { tags, params: S.IdParam, querystring: z.object({ permanent: S.Bool.optional() }), description: 'Přesune do koše; s `permanent=true` smaže natrvalo.', response: { 200: S.Ok } },
    }, async (req) => {
      await transaction((tx) => setState(tx, req.actor, (req.params as Row).id, (req.query as Row).permanent ? 'deleted' : 'trashed', type));
      return S.ok;
    });
  };

  /** Finishing a repeating task moves it to the next date instead of closing it. */
  async function completeTask(tx: Parameters<Parameters<typeof transaction>[0]>[0], id: string, input: ObjectPatch): Promise<void> {
    if (input.data!.done === undefined) return;
    const old = (await tx.one(sql`select data from objects where id = ${id} and object_type = 'task'`))?.data;
    if (!old || old.done === input.data!.done) return;
    input.data!.completed_at = input.data!.done ? new Date().toISOString() : null;
    const due = input.data!.due_at ?? old.due_at;
    const rule = input.data!.repeat_rule !== undefined ? input.data!.repeat_rule : old.repeat_rule;
    if (input.data!.done && rule && due) Object.assign(input.data!, { done: false, due_at: nextDue(due, rule) });
  }

  (Object.keys(PATH) as CrudType[]).forEach(crud);

  // ------------------------------------------------------------- state changes for any object
  const any = { tags: ['objects'] };
  app.get('/objects/:id', { schema: { ...any, summary: 'Libovolná položka podle ID, například po naskenování QR štítku', params: S.IdParam, response: { 200: S.AnyObject } } }, async (req) => (await getObject(db, req.actor, req.params.id)) as never);
  for (const [action, state] of [['archive', 'archived'], ['restore', 'active'], ['trash', 'trashed']] as const) {
    app.post(`/objects/:id/${action}`, { schema: { ...any, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
      await transaction((tx) => setState(tx, req.actor, req.params.id, state));
      return S.ok;
    });
  }
  app.get('/trash', { schema: { ...any, summary: 'Obsah koše; položky smazané spolu s nadřazenou se neopakují', querystring: S.PageQuery, response: { 200: S.pageOf(S.AnyObject) } } }, async (req) =>
    (await page(db, req.actor, { filters: [sql`o.state = 'trashed' and o.trashed_with = o.id`, canRead(req.actor, EDIT)], cursor: req.query.cursor, limit: req.query.limit })) as never);
  app.post('/trash/empty', { schema: { ...any, summary: 'Natrvalo smaže vlastní položky v koši', response: { 200: z.object({ deleted: z.number().int() }) } } }, async (req) => {
    const rows = await db.query(sql`select o.id from objects o where o.state = 'trashed' and o.trashed_with = o.id and o.owner_id = ${req.actor.userId} and ${canRead(req.actor, EDIT)}`);
    for (const r of rows) await transaction((tx) => setState(tx, req.actor, r.id, 'deleted'));
    return { deleted: rows.length };
  });
  app.post('/objects/bulk', {
    schema: { ...any, summary: 'Hromadná akce; každá položka má vlastní výsledek',
      body: z.object({ ids: z.array(S.Id).min(1).max(500), action: z.enum(['trash', 'restore', 'archive', 'delete', 'move', 'add_tags', 'remove_tags']), notebook_id: S.Id.optional(), tag_ids: z.array(S.Id).max(100).optional() }),
      response: { 200: z.object({ results: z.array(z.object({ id: S.Id, ok: z.boolean(), error: z.string().optional() })) }) } },
  }, async (req) => {
    const { ids, action, notebook_id, tag_ids = [] } = req.body;
    if (action === 'move' && !notebook_id) throw invalid('Chybí cílový zápisník.');
    const results = [];
    for (const id of new Set(ids)) {
      try {
        await transaction(async (tx) => {
          if (action === 'move') await updateObject(tx, req.actor, id, { notebook_id: notebook_id! });
          else if (action === 'add_tags' || action === 'remove_tags') {
            await lockObject(tx, req.actor, id, EDIT);
            const now: string[] = (await tx.query(sql`select to_id from links where from_id = ${id} and kind = 'tag'`)).map((r) => r.to_id);
            await updateObject(tx, req.actor, id, { tag_ids: action === 'add_tags' ? [...now, ...tag_ids] : now.filter((t) => !tag_ids.includes(t)) });
          } else await setState(tx, req.actor, id, ({ trash: 'trashed', restore: 'active', archive: 'archived', delete: 'deleted' } as const)[action]);
        });
        results.push({ id, ok: true });
      } catch (err) {
        if (!('code' in (err as Row)) || !('status' in (err as Row))) throw err;
        results.push({ id, ok: false, error: (err as Error).message });
      }
    }
    return { results };
  });

  // ------------------------------------------------------------- notes
  const n = { tags: ['notes'] };
  const Version = z.object({ revision: z.number().int(), title: z.string(), author_id: S.Id.nullable(), created_at: z.string() });
  app.get('/notes/:id/versions', { schema: { ...n, params: S.IdParam, response: { 200: S.listOf(Version) } } }, async (req) => {
    await getObject(db, req.actor, req.params.id, ['note', 'template']);
    return { items: (await db.query(sql`select revision, title, author_id, created_at from versions where object_id = ${req.params.id} order by revision desc`)) as z.infer<typeof Version>[] };
  });
  const version = async (id: string, revision: number) => {
    const v = await db.one(sql`select revision, title, author_id, created_at, content_json from versions where object_id = ${id} and revision = ${revision}`);
    if (!v) throw notFound('Tato verze neexistuje.');
    return v;
  };
  const VersionParam = z.object({ id: S.Id, revision: z.coerce.number().int() });
  app.get('/notes/:id/versions/:revision', { schema: { ...n, params: VersionParam, response: { 200: Version.extend({ content_json: S.Doc }) } } }, async (req) => {
    await getObject(db, req.actor, req.params.id, ['note', 'template']);
    return (await version(req.params.id, req.params.revision)) as never;
  });
  app.post('/notes/:id/versions/:revision/restore', { schema: { ...n, summary: 'Obnoví starší verzi jako novou revizi', params: VersionParam, response: { 200: S.Note } } }, async (req) => {
    const { id, revision } = req.params;
    await getObject(db, req.actor, id, 'note');
    const v = await version(id, revision);
    await transaction((tx) => updateObject(tx, req.actor, id, { title: v.title, content_json: v.content_json }));
    return (await getObject(db, req.actor, id)) as never;
  });

  app.get('/notes/:id/backlinks', { schema: { ...n, summary: 'Poznámky, které na tuto odkazují', params: S.IdParam, response: { 200: S.listOf(S.NoteItem) } } }, async (req) => {
    await getObject(db, req.actor, req.params.id, 'note');
    return { items: (await loadObjects(db, req.actor, { where: sql`o.object_type = 'note' and o.state = 'active' and o.id in (select from_id from links where to_id = ${req.params.id} and kind = 'note_link')`, limit: 200 })) as never };
  });

  const copyContent = async (tx: Parameters<Parameters<typeof transaction>[0]>[0], sourceId: string) =>
    (await tx.one(sql`select content_json from contents where object_id = ${sourceId}`))!.content_json as Node;

  app.post('/notes/:id/copy', { schema: { ...n, params: S.IdParam, body: z.object({ notebook_id: S.Id.optional(), title: z.string().max(1000).optional() }), response: { 201: S.Note } } }, async (req, reply) => {
    const src = await getObject(db, req.actor, req.params.id, 'note');
    const id = await transaction(async (tx) => {
      const notebook = req.body.notebook_id ?? src.notebook_id;
      const target = await lockObject(tx, req.actor, notebook, EDIT, 'notebook');
      const names = await tx.query(sql`select title from objects where id = any (${src.tag_ids})`);
      const o = await createObject(tx, req.actor, { object_type: 'note', notebook_id: notebook, title: req.body.title ?? `${src.title} (kopie)`, content_json: await copyContent(tx, src.id), tag_ids: await ensureTags(tx, req.actor, target.workspace_id, names.map((t) => t.title)) });
      return o.id;
    });
    reply.code(201);
    return (await getObject(db, req.actor, id)) as never;
  });

  app.post('/notes/merge', { schema: { ...n, summary: 'Sloučí poznámky do první z nich, ostatní přesune do koše', body: z.object({ note_ids: z.array(S.Id).min(2).max(50) }), response: { 200: S.Note } } }, async (req) => {
    const [target, ...rest] = [...new Set(req.body.note_ids)];
    if (!rest.length) throw invalid('Vyber alespoň dvě různé poznámky.');
    await transaction(async (tx) => {
      const first = await lockObject(tx, req.actor, target!, EDIT, 'note');
      const content = [...((await copyContent(tx, target!)).content ?? [])];
      const tags = new Set<string>((await tx.query(sql`select to_id from links where from_id = ${target!} and kind = 'tag'`)).map((r) => r.to_id));
      for (const id of rest) {
        const o = await lockObject(tx, req.actor, id, EDIT, 'note');
        if (o.workspace_id !== first.workspace_id) throw invalid('Sloučit jde jen poznámky ze stejného prostoru.');
        const files = await tx.query(sql`select * from objects where parent_id = ${id} and object_type = 'file' and state = 'active'`);
        for (const f of files) await copyFile(tx, req.actor, f, first);
        content.push({ type: 'horizontalRule' }, { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: o.title || 'Bez názvu' }] }, ...((await copyContent(tx, id)).content ?? []));
        for (const r of await tx.query(sql`select to_id from links where from_id = ${id} and kind = 'tag'`)) tags.add(r.to_id);
      }
      await updateObject(tx, req.actor, target!, { content_json: { type: 'doc', content }, tag_ids: [...tags] });
      for (const id of rest) await setState(tx, req.actor, id, 'trashed');
    });
    return (await getObject(db, req.actor, target!)) as never;
  });

  app.post('/notes/:id/save-as-template', { schema: { ...n, params: S.IdParam, body: z.object({ title: z.string().max(1000).optional() }), response: { 201: S.Template } } }, async (req, reply) => {
    const src = await getObject(db, req.actor, req.params.id, 'note');
    const id = await transaction(async (tx) => (await createObject(tx, req.actor, { object_type: 'template', workspace_id: src.workspace_id, title: req.body.title ?? src.title, content_json: await copyContent(tx, src.id) })).id);
    reply.code(201);
    return (await getObject(db, req.actor, id)) as never;
  });
  app.post('/templates/:id/use', { schema: { tags: ['templates'], summary: 'Založí poznámku ze šablony', params: S.IdParam, body: z.object({ notebook_id: S.Id.optional(), title: z.string().max(1000).optional() }), response: { 201: S.Note } } }, async (req, reply) => {
    const src = await getObject(db, req.actor, req.params.id, 'template');
    const id = await transaction(async (tx) => (await createObject(tx, req.actor, { object_type: 'note', notebook_id: req.body.notebook_id, title: req.body.title ?? src.title, content_json: src.content_json })).id);
    reply.code(201);
    return (await getObject(db, req.actor, id)) as never;
  });

  app.post('/capture', {
    config: { scopes: ['capture'] }, bodyLimit: 20 * 1024 * 1024,
    schema: { tags: ['capture'], summary: 'Uloží stránku nebo výběr z doplňku prohlížeče', description: 'Stačí klíč s rozsahem `capture`. Server sám nic z internetu nestahuje, obrázky pošle doplněk přes `/files`.',
      body: z.object({ title: z.string().max(1000).default(''), html: z.string().max(15_000_000).optional(), text: z.string().max(5_000_000).optional(), source_url: S.DATA.note.shape.source_url, notebook_id: S.Id.optional(), tags: z.array(z.string().min(1).max(100)).max(50).optional() }),
      response: { 201: z.object({ id: S.Id }) } },
  }, async (req, reply) => {
    const b = req.body;
    const id = await transaction(async (tx) => {
      const { fromPlaintext } = await import('../lib/richtext.ts');
      const doc = b.html ? fromHtml(b.html) : fromPlaintext(b.text ?? '');
      const o = await createObject(tx, req.actor, { object_type: 'note', notebook_id: b.notebook_id, title: b.title || b.source_url || 'Zachyceno', content_json: doc, data: b.source_url ? { source_url: b.source_url } : {} });
      if (b.tags?.length) await updateObject(tx, req.actor, o.id, { tag_ids: await ensureTags(tx, req.actor, o.workspace_id, b.tags) });
      return o.id as string;
    });
    reply.code(201);
    return { id };
  });

  // ------------------------------------------------------------- workspaces
  const w = { tags: ['workspaces'] };
  const workspace = async (req: { actor: Parameters<typeof getObject>[1] }, id: string) => (await getObject(db, req.actor, id, 'workspace')) as never;
  app.get('/workspaces', { schema: { ...w, response: { 200: S.listOf(S.Workspace) } } }, async (req) => ({
    items: (await loadObjects(db, req.actor, { where: sql`o.object_type = 'workspace' and o.state = 'active'`, order: sql`(o.data->>'kind') = 'personal' desc, o.title` })) as never,
  }));
  app.post('/workspaces', { schema: { ...w, body: S.CommonCreate.omit({ tag_ids: true, project_ids: true }).extend(S.DATA.workspace.shape), response: { 201: S.Workspace } } }, async (req, reply) => {
    if (req.actor.role === 'guest') throw forbidden();
    const { id: given, title = '', data, knowledge_policy, ai_processing_policy } = split(req.body);
    const id = await transaction((tx) => createWorkspace(tx, req.actor, { id: given, title, data: data ?? {}, knowledge_policy, ai_processing_policy }));
    reply.code(201);
    return workspace(req, id);
  });
  app.get('/workspaces/:id', { schema: { ...w, params: S.IdParam, response: { 200: S.Workspace } } }, (req) => workspace(req, req.params.id));
  app.patch('/workspaces/:id', { schema: { ...w, params: S.IdParam, body: S.CommonPatch.omit({ tag_ids: true, project_ids: true }).extend(S.DATA.workspace.shape), response: { 200: S.Workspace } } }, async (req) => {
    await transaction(async (tx) => {
      await lockObject(tx, req.actor, req.params.id, MANAGE, 'workspace');
      const { workspace_id: _w, notebook_id: _n, parent_id: _p, ...patch } = split(req.body);
      await updateObject(tx, req.actor, req.params.id, patch, 'workspace');
    });
    return workspace(req, req.params.id);
  });
  app.delete('/workspaces/:id', { schema: { ...w, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await transaction((tx) => setState(tx, req.actor, req.params.id, 'trashed', 'workspace'));
    return S.ok;
  });

  const Member = S.PublicUser.extend({ role: S.WorkspaceRole, created_at: z.string() });
  app.get('/workspaces/:id/members', { schema: { ...w, params: S.IdParam, response: { 200: S.listOf(Member) } } }, async (req) => {
    const member = await db.one(sql`select 1 from workspace_members where workspace_id = ${req.params.id} and user_id = ${req.actor.userId}`);
    if (!member) throw notFound();
    return { items: (await db.query(sql`select u.id, u.email, u.name as display_name, m.role, m.created_at from workspace_members m join users u on u.id = m.user_id where m.workspace_id = ${req.params.id} order by u.name`)) as z.infer<typeof Member>[] };
  });
  app.put('/workspaces/:id/members/:user_id', { schema: { ...w, summary: 'Přidá člena nebo změní jeho roli', params: z.object({ id: S.Id, user_id: S.Id }), body: z.object({ role: S.WorkspaceRole }), response: { 200: S.Ok } } }, async (req) => {
    const { id, user_id } = req.params;
    await transaction(async (tx) => {
      const ws = await lockObject(tx, req.actor, id, MANAGE, 'workspace');
      if (ws.data.kind === 'personal') throw invalid('Osobní prostor nejde sdílet celý. Sdílej zápisník nebo založ společný prostor.');
      const old = await tx.one(sql`select role from workspace_members where workspace_id = ${id} and user_id = ${user_id}`);
      if ((req.body.role === 'owner' || old?.role === 'owner') && ws.lvl < OWNER) throw forbidden('Vlastníka smí měnit jen vlastník.');
      if (!(await tx.one(sql`select 1 from users where id = ${user_id} and status = 'active'`))) throw notFound('Uživatel neexistuje.');
      await tx.run(sql`insert into workspace_members (workspace_id, user_id, role) values (${id}, ${user_id}, ${req.body.role}) on conflict (workspace_id, user_id) do update set role = excluded.role`);
      await requireOwner(tx, id);
      await accessChanged(tx, req.actor, ws, user_id);
      await audit(tx, req.actor, 'workspace.member_set', id, { user_id, role: req.body.role });
    });
    return S.ok;
  });
  app.delete('/workspaces/:id/members/:user_id', { schema: { ...w, params: z.object({ id: S.Id, user_id: S.Id }), response: { 200: S.Ok } } }, async (req) => {
    const { id, user_id } = req.params;
    await transaction(async (tx) => {
      const ws = await lockObject(tx, req.actor, id, user_id === req.actor.userId ? 1 : MANAGE, 'workspace');
      const old = await tx.one(sql`select role from workspace_members where workspace_id = ${id} and user_id = ${user_id}`);
      if (!old) throw notFound();
      if (old.role === 'owner' && ws.lvl < OWNER) throw forbidden('Vlastníka smí odebrat jen vlastník.');
      await tx.run(sql`delete from workspace_members where workspace_id = ${id} and user_id = ${user_id}`);
      await requireOwner(tx, id);
      await accessChanged(tx, req.actor, ws, user_id);
      await audit(tx, req.actor, 'workspace.member_removed', id, { user_id });
    });
    return S.ok;
  });
  const requireOwner = async (tx: Parameters<Parameters<typeof transaction>[0]>[0], id: string) => {
    if (!(await tx.one(sql`select 1 from workspace_members where workspace_id = ${id} and role = 'owner'`))) throw invalid('Prostor musí mít alespoň jednoho vlastníka.');
  };

  app.get('/users/lookup', { schema: { tags: ['workspaces'], summary: 'Najde uživatele serveru podle celého e-mailu, pro sdílení', querystring: z.object({ email: S.Email }), response: { 200: S.PublicUser } } }, async (req) => {
    const u = await db.one(sql`select id, email, name as display_name from users where email = ${req.query.email} and status = 'active'`);
    if (!u) throw notFound('Uživatel s tímto e-mailem tu nemá účet.');
    return u as z.infer<typeof S.PublicUser>;
  });

  // ------------------------------------------------------------- personal shortcuts
  app.get('/shortcuts', { schema: { tags: ['shortcuts'], response: { 200: S.listOf(S.AnyObject) } } }, async (req) => ({
    items: (await loadObjects(db, req.actor, { where: sql`o.state = 'active' and exists (select 1 from shortcuts s where s.object_id = o.id and s.user_id = ${req.actor.userId})`, order: sql`(select position from shortcuts s where s.object_id = o.id and s.user_id = ${req.actor.userId})` })) as never,
  }));
  app.put('/shortcuts', { schema: { tags: ['shortcuts'], summary: 'Uloží celý seznam zkratek v daném pořadí', body: z.object({ object_ids: z.array(S.Id).max(250) }), response: { 200: S.Ok } } }, async (req) => {
    await transaction(async (tx) => {
      const allowed = new Set((await tx.query(sql`select o.id from objects o where o.id = any (${req.body.object_ids}) and ${canRead(req.actor)}`)).map((r) => r.id));
      await tx.run(sql`delete from shortcuts where user_id = ${req.actor.userId}`);
      const rows = [...new Set(req.body.object_ids)].filter((id) => allowed.has(id)).map((object_id, position) => ({ object_id, position }));
      await tx.run(sql`insert into shortcuts (user_id, object_id, position) select ${req.actor.userId}, object_id, position from jsonb_to_recordset(${json(rows)}::jsonb) as x(object_id uuid, position int)`);
    });
    return S.ok;
  });
}

/** Lets one user's devices know that what they may read has changed. */
export async function accessChanged(tx: Parameters<Parameters<typeof transaction>[0]>[0], actor: Parameters<typeof getObject>[1], o: Row, userId: string): Promise<void> {
  const rows = await tx.query(sql`select id, object_type, workspace_id, revision from objects where state <> 'deleted' and
    (id = ${o.id} or ${o.object_type === 'workspace' ? sql`workspace_id = ${o.id}` : o.object_type === 'notebook' ? sql`notebook_id = ${o.id}` : sql`ancestor_ids @> array[${o.id}]::uuid[]`})`);
  journal(tx, actor.userId, ...rows.map((r) => ({ event: 'access.permission_changed', objectId: r.id, objectType: r.object_type, workspaceId: r.workspace_id, revision: r.revision, aspects: ['access' as const], onlyUserId: userId })));
}
export { journalDescendants, publicType };
