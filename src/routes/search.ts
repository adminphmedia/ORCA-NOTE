import { z } from 'zod';
import type { App } from '../app.ts';
import { db, empty, join, raw, sql, type Sql } from '../db.ts';
import { invalid, notFound } from '../errors.ts';
import { normalize, snippet, stem, termQuery, words } from '../lib/text.ts';
import { canRead, loadObjects, OBJECT_TYPES } from '../objects.ts';
import * as S from '../schemas.ts';

export interface ParsedQuery { where: Sql[]; terms: string[] }

const DAY = 86_400_000;
/** Evernote style dates: 20260131, day-7, week-1, month, year-2 */
export function parseDate(v: string, now = new Date()): string | undefined {
  const abs = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(v);
  if (abs) {
    const d = new Date(`${abs[1]}-${abs[2]}-${abs[3]}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const rel = /^(day|week|month|year)(?:-(\d{1,4}))?$/.exec(v);
  if (!rel) return undefined;
  const n = Number(rel[2] ?? 0);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (rel[1] === 'day') return new Date(d.getTime() - n * DAY).toISOString();
  if (rel[1] === 'week') return new Date(d.getTime() - (((d.getUTCDay() + 6) % 7) + 7 * n) * DAY).toISOString();
  if (rel[1] === 'month') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString();
  return new Date(Date.UTC(d.getUTCFullYear() - n, 0, 1)).toISOString();
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

/** Turns `faktura tag:auto -tag:vyřízeno "přesná věta" created:day-30` into conditions. */
export function parseQuery(q: string): ParsedQuery {
  const all: Sql[] = [];
  const terms: string[] = [];
  let any = false;
  const token = /(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/gu;
  const byTitle = (type: string, v: string) => (v.endsWith('*') ? sql`x.object_type = ${type} and lower(x.title) like ${like(v.slice(0, -1).toLowerCase()).slice(1)}` : sql`x.object_type = ${type} and lower(x.title) = lower(${v})`);
  for (const [, minus, key, quoted, bare] of q.matchAll(token)) {
    const value = (quoted ?? bare ?? '').trim();
    if (key === 'any') { any = true; continue; }
    let c: Sql | undefined;
    switch (key?.toLowerCase()) {
      case 'tag': c = sql`exists (select 1 from links l join objects x on x.id = l.to_id where l.from_id = any (array[o.id, o.parent_id]) and l.kind = 'tag' and ${byTitle('tag', value)})`; break;
      case 'notebook': c = sql`exists (select 1 from objects x where x.id = o.notebook_id and ${byTitle('notebook', value)})`; break;
      case 'stack': c = sql`exists (select 1 from objects n join objects x on x.id = n.parent_id where n.id = o.notebook_id and ${byTitle('notebook_stack', value)})`; break;
      case 'intitle': c = join(words(value).map((w) => sql`s.tsv @@ ${termQuery(w).replace(/(:\*)?( \||\))/g, (_m, star, end) => `${star ? ':*A' : ':A'}${end}`)}::tsquery`), ' and '); if (!words(value).length) c = undefined; break;
      case 'created': case 'updated': {
        const d = parseDate(value);
        if (!d) throw invalid(`Neplatné datum v hledání: ${value}`);
        c = sql`${raw(key!.toLowerCase() === 'created' ? 'o.created_at' : 'o.updated_at')} >= ${d}::timestamptz`;
        break;
      }
      case 'resource': c = sql`exists (select 1 from files f join objects x on x.id = f.object_id where f.current and (x.id = o.id or x.parent_id = o.id) and x.state = 'active' and f.mime_type like ${value.replace(/[\\%_]/g, '\\$&').replace(/\*/g, '%')})`; break;
      case 'todo': c = value === 'true' ? sql`(o.data->>'todo_count')::int > (o.data->>'open_todo_count')::int` : value === 'false' ? sql`(o.data->>'open_todo_count')::int > 0` : sql`(o.data->>'todo_count')::int > 0`; break;
      case 'source': c = sql`o.data->>'source_url' ilike ${like(value.replace(/\*/g, ''))}`; break;
      case 'author': c = sql`exists (select 1 from users u where u.id = o.owner_id and (u.name ilike ${like(value)} or u.email = ${value}))`; break;
      case 'type': c = sql`o.object_type = ${value}`; break;
      default: {
        const text = key ? `${key}:${value}` : value;
        const list = words(text);
        if (!list.length) continue;
        if (!minus) terms.push(...list);
        c = quoted !== undefined && list.length > 1
          ? sql`s.norm like ${like(normalize(text))}`
          : join(list.map((w) => sql`s.tsv @@ ${termQuery(w)}::tsquery`), ' and ');
      }
    }
    if (c) all.push(minus ? sql`not (${c})` : sql`(${c})`);
  }
  return { where: any && all.length ? [sql`(${join(all, ' or ')})`] : all, terms };
}

export function searchRoutes(app: App): void {
  const tags = ['search'];
  const Hit = z.object({
    object: S.AnyObject,
    note: z.object({ id: S.Id, title: z.string() }).nullable().describe('U souboru poznámka, ke které patří'),
    snippet: z.object({ text: z.string(), highlights: z.array(z.tuple([z.number(), z.number()])).describe('Rozsahy znaků, které se mají zvýraznit') }),
    score: z.number(),
  });
  app.get('/search', {
    schema: {
      tags, summary: 'Hledání v poznámkách, souborech i textu ze skenů',
      description: 'Najde i skloňované tvary a slova bez diakritiky. Umí `"přesnou větu"`, `-slovo`, `any:`, `tag:`, `notebook:`, `stack:`, `intitle:`, `created:20260101`, `updated:day-7`, `resource:image/*`, `todo:false`, `source:`, `author:` a `type:`.',
      querystring: z.object({
        q: z.string().max(1000), workspace_id: S.Id.optional(), notebook_id: S.Id.optional(), tag_id: S.Id.optional(), owner_id: S.Id.optional(),
        types: z.string().optional().describe('Typy oddělené čárkou, výchozí note,file'), created_after: S.IsoDate.optional(), created_before: S.IsoDate.optional(),
        has_tasks: S.Bool.optional(), has_files: S.Bool.optional(), include_archived: S.Bool.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).max(10_000).default(0),
      }),
      response: { 200: z.object({ items: z.array(Hit), next_offset: z.number().nullable() }) },
    },
  }, async (req) => {
    const q = req.query;
    const parsed = parseQuery(q.q);
    const types = q.types?.split(',') ?? (/(^|\s)-?type:/.test(q.q) ? [...OBJECT_TYPES] : ['note', 'file']);
    const f: Sql[] = [sql`o.object_type = any (${types})`, q.include_archived ? sql`o.state in ('active','archived')` : sql`o.state = 'active'`, ...parsed.where];
    if (q.workspace_id) f.push(sql`o.workspace_id = ${q.workspace_id}`);
    if (q.notebook_id) f.push(sql`o.notebook_id = ${q.notebook_id}`);
    if (q.owner_id) f.push(sql`o.owner_id = ${q.owner_id}`);
    if (q.tag_id) f.push(sql`exists (select 1 from links l where l.from_id = any (array[o.id, o.parent_id]) and l.kind = 'tag' and l.to_id = ${q.tag_id})`);
    if (q.created_after) f.push(sql`o.created_at >= ${q.created_after}::timestamptz`);
    if (q.created_before) f.push(sql`o.created_at < ${q.created_before}::timestamptz`);
    if (q.has_files !== undefined) f.push(sql`exists (select 1 from objects x where x.parent_id = o.id and x.object_type = 'file' and x.state = 'active') = ${q.has_files}`);
    if (q.has_tasks !== undefined) f.push(sql`(coalesce((o.data->>'todo_count')::int, 0) > 0 or exists (select 1 from objects x where x.parent_id = o.id and x.object_type = 'task' and x.state = 'active')) = ${q.has_tasks}`);
    const rank = parsed.terms.length ? sql`ts_rank(s.tsv, ${parsed.terms.map((t) => termQuery(t)).join(' | ')}::tsquery, 1)` : sql`0::real`;
    const hits = await db.query(sql`select h.id, h.score, p.id as note_id, p.title as note_title, coalesce(c.plaintext, fl.text, '') as body
      from (select o.id, o.parent_id, o.updated_at, ${rank} as score from objects o join search_index s on s.object_id = o.id
        where ${canRead(req.actor)} and ${join(f, ' and ')}
        order by score desc, o.updated_at desc, o.id limit ${q.limit + 1} offset ${q.offset}) h
      left join contents c on c.object_id = h.id left join files fl on fl.object_id = h.id and fl.current
      left join objects p on p.id = h.parent_id and p.object_type = 'note'
      order by h.score desc, h.updated_at desc, h.id`);
    const more = hits.length > q.limit;
    if (more) hits.pop();
    const objects = new Map((hits.length ? await loadObjects(db, req.actor, { where: sql`o.id = any (${hits.map((h) => h.id)})` }) : []).map((o) => [o.id, o]));
    return {
      items: hits.filter((h) => objects.has(h.id)).map((h) => ({ object: objects.get(h.id) as never, note: h.note_id ? { id: h.note_id, title: h.note_title } : null, snippet: snippet(h.body, parsed.terms), score: h.score })),
      next_offset: more ? q.offset + q.limit : null,
    };
  });

  app.get('/search/suggest', { schema: { tags, summary: 'Našeptávač názvů pro paletu příkazů a odkazy', querystring: z.object({ q: z.string().max(200), types: z.string().optional() }), response: { 200: S.listOf(z.object({ id: S.Id, object_type: z.string(), title: z.string() })) } } }, async (req) => {
    const list = words(req.query.q);
    const types = req.query.types?.split(',') ?? ['note', 'notebook', 'tag', 'file', 'project'];
    const match = list.length ? join(list.map((w) => sql`s.tsv @@ ${`st0${stem(w)}:A | ${w}:*A`}::tsquery`), ' and ') : empty;
    return { items: (await db.query(sql`select o.id, o.object_type, o.title from objects o join search_index s on s.object_id = o.id
      where ${canRead(req.actor)} and o.state = 'active' and o.object_type = any (${types}) ${list.length ? sql`and ${match}` : empty} order by o.updated_at desc limit 15`)) as { id: string; object_type: string; title: string }[] };
  });

  const Saved = z.object({ id: S.Id, name: z.string(), query: z.string(), created_at: z.string() });
  const body = z.object({ name: z.string().min(1).max(200), query: z.string().max(1000) });
  app.get('/saved-searches', { schema: { tags, response: { 200: S.listOf(Saved) } } }, async (req) => ({ items: (await db.query(sql`select id, name, query, created_at from saved_searches where user_id = ${req.actor.userId} order by name`)) as z.infer<typeof Saved>[] }));
  app.post('/saved-searches', { schema: { tags, body, response: { 201: Saved } } }, async (req, reply) => {
    parseQuery(req.body.query);
    reply.code(201);
    return (await db.one(sql`insert into saved_searches (user_id, name, query) values (${req.actor.userId}, ${req.body.name}, ${req.body.query}) returning id, name, query, created_at`)) as z.infer<typeof Saved>;
  });
  app.delete('/saved-searches/:id', { schema: { tags, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    if (!(await db.run(sql`delete from saved_searches where id = ${req.params.id} and user_id = ${req.actor.userId}`))) throw notFound();
    return S.ok;
  });
}
