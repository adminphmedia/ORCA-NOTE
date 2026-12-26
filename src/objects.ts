import { randomUUID } from 'node:crypto';
import { empty, join, json, raw, sql, type Db, type Row, type Sql, type Tx } from './db.ts';
import { ApiError, forbidden, invalid, notFound } from './errors.ts';
import { canonicalJson, sha256 } from './lib/crypto.ts';
import { references, remap, sanitizeDoc, toMarkdown, toPlaintext, type Node } from './lib/richtext.ts';
import { indexText, normalize } from './lib/text.ts';

export const OBJECT_TYPES = ['workspace', 'notebook_stack', 'notebook', 'note', 'template', 'file', 'tag', 'task', 'project', 'contact', 'asset', 'meeting', 'transcript'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];
export type State = 'active' | 'archived' | 'trashed' | 'deleted';
export const KNOWLEDGE = ['private', 'manual_approval', 'automatic', 'metadata_only'] as const;
export const AI = ['ai_disabled', 'local_only', 'approved_providers', 'external_allowed'] as const;
export type Aspect = 'created' | 'content' | 'metadata' | 'policy' | 'state' | 'access';

export interface Actor {
  userId: string;
  role: 'admin' | 'user' | 'guest';
  sessionId?: string;
  ip?: string;
}

export const READ = 1;
export const EDIT = 2;
export const MANAGE = 3;
export const OWNER = 4;

/** Name used in events and in the integration API; a file is a "document" there. */
export const publicType = (t: string) => (t === 'file' ? 'document' : t);
const VERSION_WINDOW_MIN = 10;

// ---------------------------------------------------------------- journal

export interface Change {
  event: string;
  objectId: string;
  objectType: string;
  workspaceId: string;
  revision: number;
  aspects: Aspect[];
  onlyUserId?: string;
  onlyClientId?: string;
}

const pending = new WeakMap<Tx, { list: Change[]; userId: string | null }>();

/**
 * Queues journal rows. They are written in the same transaction as the change itself (outbox), as its
 * last statements and under an advisory lock, so sequence numbers always follow commit order and
 * a reader can never skip a change that commits late.
 */
export function journal(tx: Tx, userId: string | null, ...changes: Change[]): void {
  let entry = pending.get(tx);
  if (!entry) {
    entry = { list: [], userId };
    pending.set(tx, entry);
    const queue = entry;
    tx.beforeCommit(async () => {
      if (!queue.list.length) return;
      await tx.run(sql`select pg_advisory_xact_lock(727002)`);
      await tx.run(sql`insert into changes (event_type, object_id, object_type, workspace_id, revision, aspects, user_id, only_user_id, only_client_id)
        select x.event, x."objectId", x."objectType", x."workspaceId", x.revision,
          array(select jsonb_array_elements_text(x.aspects)), ${queue.userId}::uuid, x."onlyUserId", x."onlyClientId"
        from rows from (jsonb_to_recordset(${json(queue.list)}::jsonb) as (event text, "objectId" uuid, "objectType" text, "workspaceId" uuid,
          revision bigint, aspects jsonb, "onlyUserId" uuid, "onlyClientId" uuid)) with ordinality
          as x(event, "objectId", "objectType", "workspaceId", revision, aspects, "onlyUserId", "onlyClientId", ord) order by x.ord`);
      await tx.run(sql`select pg_notify('orca_changes', '')`);
    });
  }
  entry.list.push(...changes);
}

const change = (o: Row, verb: string, aspects: Aspect[]): Change => ({
  event: verb.includes('.') ? verb : `${publicType(o.object_type)}.${verb}`,
  objectId: o.id, objectType: o.object_type, workspaceId: o.workspace_id, revision: o.revision, aspects,
});

export async function audit(db: Db, actor: { userId?: string | null; clientId?: string | null; ip?: string | undefined }, action: string, objectId?: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  await db.run(sql`insert into audit_events (user_id, client_id, action, object_id, ip, detail)
    values (${actor.userId ?? null}, ${actor.clientId ?? null}, ${action}, ${objectId ?? null}, ${actor.ip ?? null}, ${json(detail)}::jsonb)`);
}

// ---------------------------------------------------------------- reading

export const policyName = (level: number, needsApproval: boolean): (typeof KNOWLEDGE)[number] =>
  level === 0 ? 'private' : level === 1 ? 'metadata_only' : needsApproval ? 'manual_approval' : 'automatic';

const accessName = (level: number) => (level >= MANAGE ? 'manage' : level === EDIT ? 'edit' : 'read');

/** Objects the user may read. `o` must be the alias of `objects`. */
export const canRead = (actor: Actor, min = READ): Sql =>
  actor.role === 'guest' && min > READ ? sql`false` : min > READ ? sql`(${visible(actor.userId)} and access_level(o, ${actor.userId}) >= ${min})` : visible(actor.userId);

/**
 * The same as `access_level(o, user) >= 1`, but the user's workspaces and shares are looked up once
 * per query instead of once per row, so lists stay fast with tens of thousands of notes.
 */
export const visible = (userId: string): Sql => sql`(o.workspace_id = any (array(select workspace_id from workspace_members where user_id = ${userId}))
  or array[o.id, o.notebook_id] || o.ancestor_ids && array(select object_id from shares where user_id = ${userId} and (expires_at is null or expires_at > now())))`;

const memoryState = sql`case
  when not coalesce((select (settings->>'integrations_enabled')::boolean from instance), false)
    or not exists (select 1 from integration_clients where enabled and revoked_at is null) then 'integration_off'
  when p.content_level = 0 then (case when d.revoked then 'revoked' else 'private' end)
  when v.visible and d.revision >= o.revision then 'fetched'
  when v.visible and d.revision is not null then 'update_pending'
  when v.visible then 'allowed'
  when p.needs_approval and not coalesce(ap.decided, false) then 'awaiting_approval'
  when d.revoked then 'revoked'
  else 'blocked' end`;

export interface LoadOptions {
  where?: Sql;
  order?: Sql;
  limit?: number;
  content?: boolean;
  min?: number;
}

export async function loadObjects(db: Db, actor: Actor, opts: LoadOptions): Promise<Row[]> {
  const rows = await db.query(sql`
    select o.*, access_level(o, ${actor.userId}) as lvl, p.content_level, p.needs_approval, p.ai,
      array(select to_id from links where from_id = o.id and kind = 'tag') as tag_ids,
      array(select to_id from links where from_id = o.id and kind = 'project') as project_ids,
      ${opts.content ? sql`c.content_json, c.markdown, c.plaintext,` : sql`left(c.plaintext, 240) as preview,`}
      f.version as f_version, f.sha256, f.filename, f.mime_type, f.size, f.text_source, f.text_status, f.text_error, f.page_count, f.thumb_sha256,
      ${opts.content ? sql`f.text as f_text,` : empty}
      case when o.object_type in ('note','template') then
        (select jsonb_agg(jsonb_build_object('id', x.id, 'mime_type', xf.mime_type) order by x.created_at) from objects x join files xf on xf.object_id = x.id and xf.current
         where x.parent_id = o.id and x.object_type = 'file' and x.state in ('active','archived') ) end as attachments,
      case when o.object_type in ('note','file') then ${memoryState} end as memory_state
    from (select o.id from objects o
      where ${canRead(actor, opts.min)} and o.state <> 'deleted' ${opts.where ? sql`and ${opts.where}` : empty}
      ${opts.order ? sql`order by ${opts.order}` : empty}
      ${opts.limit ? sql`limit ${opts.limit}` : empty}) hit
    join objects o on o.id = hit.id
    left join contents c on c.object_id = o.id
    left join files f on f.object_id = o.id and f.current
    cross join lateral effective_policy(o) p
    left join lateral (select max(revision) as revision, bool_or(revoked_at is not null) as revoked from integration_deliveries where object_id = o.id) d on o.object_type in ('note','file')
    left join lateral (select bool_or(integration_level(o, k.id) > 0) as visible from integration_clients k where k.enabled and k.revoked_at is null) v on o.object_type in ('note','file')
    left join lateral (select true as decided from integration_approvals a where a.object_id = o.id and a.content_revision = o.content_revision limit 1) ap on true
    ${opts.order ? sql`order by ${opts.order}` : empty}`);
  return rows.map((r) => serialize(r, actor, !!opts.content));
}

function serialize(r: Row, actor: Actor, full: boolean): Row {
  const base: Row = {
    ...r.data,
    id: r.id,
    object_type: r.object_type,
    workspace_id: r.workspace_id,
    notebook_id: r.notebook_id,
    parent_id: r.parent_id,
    owner_id: r.owner_id,
    title: r.title,
    state: r.state,
    trashed_at: r.trashed_at,
    revision: r.revision,
    content_revision: r.content_revision,
    content_hash: r.content_hash,
    created_at: r.created_at,
    updated_at: r.updated_at,
    updated_by: r.updated_by,
    tag_ids: r.tag_ids,
    project_ids: r.project_ids,
    access: accessName(actor.role === 'guest' ? READ : r.lvl),
    knowledge_policy: r.knowledge_policy,
    ai_processing_policy: r.ai_processing_policy,
    effective_knowledge_policy: policyName(r.content_level, r.needs_approval),
    effective_requires_approval: r.needs_approval,
    effective_ai_processing_policy: AI[r.ai as number],
  };
  if (r.object_type === 'note' || r.object_type === 'template') {
    const attachments: Row[] = r.attachments ?? [];
    base.file_ids = attachments.map((a) => a.id);
    base.thumbnail_file_id = attachments.find((a) => a.mime_type.startsWith('image/'))?.id ?? null;
    if (full) Object.assign(base, { content_json: r.content_json, markdown: r.markdown, plaintext: r.plaintext });
    else base.preview = r.preview ?? '';
  }
  if (r.object_type === 'file') {
    Object.assign(base, {
      filename: r.filename, mime_type: r.mime_type, size_bytes: r.size, sha256: r.sha256, version: r.f_version, page_count: r.page_count,
      note_ids: r.parent_id ? [r.parent_id] : [],
      processing: ({ pending: 'queued', done: 'done', none: 'none', failed: 'failed' } as Row)[r.text_status],
      processing_error: r.text_error,
      derived_text_kind: r.text_source,
      has_thumbnail: !!r.thumb_sha256,
    });
    if (full) base.text = r.f_text;
  }
  if (r.memory_state) base.memory_state = r.memory_state;
  if (r.object_type === 'workspace') base.my_role = (['', 'viewer', 'editor', 'admin', 'owner'] as const)[r.lvl as number];
  return base;
}

export async function getObject(db: Db, actor: Actor, id: string, type?: ObjectType | ObjectType[]): Promise<Row> {
  const types = type ? [type].flat() : null;
  const [row] = await loadObjects(db, actor, { where: sql`o.id = ${id} ${types ? sql`and o.object_type = any (${types})` : empty}`, content: true });
  if (!row) throw notFound();
  return row;
}

/** Locks the row and checks access. Invisible objects answer "not found", so IDs reveal nothing. */
export async function lockObject(tx: Db, actor: Actor, id: string, min: number, type?: ObjectType | ObjectType[], mode: 'update' | 'share' = 'update'): Promise<Row> {
  const row = await tx.one(sql`select o.*, access_level(o, ${actor.userId}) as lvl from objects o where o.id = ${id} and o.state <> 'deleted' for ${raw(mode)}`);
  if (!row || row.lvl < READ || (type && ![type].flat().includes(row.object_type))) throw notFound();
  if (row.lvl < min || (actor.role === 'guest' && min > READ)) throw forbidden();
  return row;
}

// ---------------------------------------------------------------- writing

export interface ObjectInput {
  id?: string | undefined;
  object_type: ObjectType;
  workspace_id?: string | null | undefined;
  notebook_id?: string | null | undefined;
  parent_id?: string | null | undefined;
  title?: string | undefined;
  data?: Row | undefined;
  content_json?: unknown;
  tag_ids?: string[] | undefined;
  project_ids?: string[] | undefined;
  knowledge_policy?: string | null | undefined;
  ai_processing_policy?: string | null | undefined;
  created_at?: string | undefined;
  updated_at?: string | undefined;
}

export type ObjectPatch = Partial<Omit<ObjectInput, 'id' | 'object_type'>> & { base_revision?: number | undefined };

const HAS_CONTENT = new Set<string>(['note', 'template']);
const IN_NOTEBOOK = new Set<string>(['note', 'file']);

const hashOf = (type: string, title: string, data: Row, markdown?: string, fileSha?: string) =>
  `sha256:${type === 'file' && fileSha ? fileSha : HAS_CONTENT.has(type) ? sha256(`${title}\n\n${markdown}`) : sha256(canonicalJson({ title, ...data }))}`;

async function setLinks(tx: Tx, o: Row, kind: 'tag' | 'project' | 'note_link', ids: string[]): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (kind !== 'note_link' && unique.length) {
    const ok = await tx.query(sql`select id from objects where id = any (${unique}) and object_type = ${kind} and workspace_id = ${o.workspace_id} and state in ('active','archived')`);
    if (ok.length !== unique.length) throw invalid(kind === 'tag' ? 'Některý štítek v tomto prostoru neexistuje.' : 'Některý projekt v tomto prostoru neexistuje.');
  }
  const removed = await tx.run(sql`delete from links where from_id = ${o.id} and kind = ${kind} and not (to_id = any (${unique}))`);
  const added = await tx.run(sql`insert into links (from_id, to_id, kind)
    select ${o.id}, id, ${kind} from objects where id = any (${unique}) and id <> ${o.id} and state <> 'deleted' on conflict do nothing`);
  return removed + added > 0;
}

export async function reindex(tx: Db, o: Row, body: string): Promise<void> {
  const text = body.slice(0, 400_000);
  await tx.run(sql`insert into search_index (object_id, tsv, norm)
    values (${o.id}, setweight(to_tsvector('simple', ${indexText(o.title)}), 'A') || setweight(to_tsvector('simple', ${indexText(text)}), 'B'), ${normalize(`${o.title}\n${text}`)})
    on conflict (object_id) do update set tsv = excluded.tsv, norm = excluded.norm`);
}

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

/**
 * Files used in a note must belong to it, otherwise the note's access rules would not cover them.
 * Loose files are adopted, files of another note are copied and the document is rewritten.
 */
async function claimFiles(tx: Tx, actor: Actor, note: Row, doc: Node): Promise<Node> {
  const { fileIds } = references(doc);
  if (!fileIds.length) return doc;
  const files = await tx.query(sql`select o.* from objects o where o.id = any (${fileIds}) and o.object_type = 'file' and o.state in ('active','archived') and ${canRead(actor)} for update`);
  const map = new Map<string, string>();
  for (const f of files) {
    if (f.parent_id === note.id) continue;
    if (!f.parent_id && f.owner_id === actor.userId) await relocate(tx, actor, f, { workspace_id: note.workspace_id, notebook_id: note.notebook_id, parent: note });
    else map.set(f.id, (await copyFile(tx, actor, f, note)).id);
  }
  return map.size ? remap(doc, map) : doc;
}

export async function copyFile(tx: Tx, actor: Actor, file: Row, note: Row): Promise<Row> {
  const copy = await createObject(tx, actor, { object_type: 'file', parent_id: note.id, title: file.title, data: file.data }, { trusted: true });
  await tx.run(sql`insert into files (object_id, version, current, sha256, filename, mime_type, size, text, text_source, text_status, page_count, thumb_sha256, created_by)
    select ${copy.id}, 1, true, sha256, filename, mime_type, size, text, text_source, text_status, page_count, thumb_sha256, ${actor.userId} from files where object_id = ${file.id} and current`);
  await tx.run(sql`insert into search_index select ${copy.id}, tsv, norm from search_index where object_id = ${file.id} on conflict do nothing`);
  await tx.run(sql`update objects set content_hash = ${file.content_hash} where id = ${copy.id}`);
  return copy;
}

async function relocate(tx: Tx, actor: Actor, o: Row, to: { workspace_id: string; notebook_id: string | null; parent: Row | null }): Promise<Row> {
  const ancestors = to.parent ? [to.parent.id, ...to.parent.ancestor_ids] : [];
  if (ancestors.includes(o.id)) throw invalid('Položku nejde vložit do sebe samé.');
  const moved = (await tx.one(sql`update objects set workspace_id = ${to.workspace_id}, notebook_id = ${to.notebook_id}, parent_id = ${to.parent?.id ?? null},
    ancestor_ids = ${ancestors}::uuid[], revision = revision + 1, updated_at = now(), updated_by = ${actor.userId} where id = ${o.id} returning *`))!;
  const children = o.object_type === 'notebook'
    ? await tx.query(sql`update objects set workspace_id = ${to.workspace_id}, revision = revision + 1 where notebook_id = ${o.id} returning *`)
    : await tx.query(sql`update objects set workspace_id = ${to.workspace_id}, notebook_id = ${to.notebook_id}, revision = revision + 1,
        ancestor_ids = ancestor_ids[1:array_position(ancestor_ids, ${o.id})] || ${ancestors}::uuid[]
        where ancestor_ids @> array[${o.id}]::uuid[] returning *`);
  if (to.workspace_id !== o.workspace_id) await remapTags(tx, actor, [moved, ...children]);
  journal(tx, actor.userId, change(moved, 'updated', ['metadata', 'access']), ...children.map((c) => change(c, 'access.permission_changed', ['access'])));
  return moved;
}

/** Tags and projects belong to a workspace. Moving elsewhere keeps tags by name and drops project links. */
async function remapTags(tx: Tx, actor: Actor, moved: Row[]): Promise<void> {
  for (const o of moved) {
    const names = await tx.query(sql`select t.title from links l join objects t on t.id = l.to_id where l.from_id = ${o.id} and l.kind = 'tag'`);
    await tx.run(sql`delete from links where from_id = ${o.id} and kind in ('tag','project')`);
    if (names.length) await setLinks(tx, o, 'tag', await ensureTags(tx, actor, o.workspace_id, names.map((n) => n.title)));
  }
}

export async function ensureTags(tx: Tx, actor: Actor, workspaceId: string, names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const name of new Set(names.map((n) => n.trim()).filter(Boolean))) {
    const found = await tx.one(sql`select id from objects where workspace_id = ${workspaceId} and object_type = 'tag' and lower(title) = lower(${name}) and state in ('active','archived')`);
    ids.push(found ? found.id : (await createObject(tx, actor, { object_type: 'tag', workspace_id: workspaceId, title: name }, { trusted: true })).id);
  }
  return ids;
}

export async function defaultNotebook(tx: Db, workspaceId: string): Promise<string> {
  const row = await tx.one(sql`select id from objects where workspace_id = ${workspaceId} and object_type = 'notebook' and state = 'active' order by (data->>'is_default')::boolean desc nulls last, created_at limit 1`);
  if (!row) throw invalid('Prostor nemá žádný zápisník.');
  return row.id;
}

async function place(tx: Tx, actor: Actor, input: { object_type: string; workspace_id?: string | null | undefined; notebook_id?: string | null | undefined; parent_id?: string | null | undefined }, trusted: boolean) {
  const min = trusted ? 0 : EDIT;
  if (input.parent_id) {
    const parent = await lockObject(tx, actor, input.parent_id, min, undefined, 'share');
    const expected: Partial<Record<string, string[]>> = { notebook: ['notebook_stack'], tag: ['tag'], file: ['note', 'template', 'project', 'contact', 'asset', 'meeting', 'task'], task: ['note', 'project', 'meeting', 'task'], transcript: ['file', 'meeting', 'note'] };
    if (!expected[input.object_type]?.includes(parent.object_type)) throw invalid('Položku nejde vložit pod zvolenou nadřazenou položku.');
    if (parent.state === 'trashed') throw invalid('Nadřazená položka je v koši.');
    return { workspace_id: parent.workspace_id as string, notebook_id: parent.notebook_id as string | null, parent };
  }
  if (input.notebook_id) {
    if (!IN_NOTEBOOK.has(input.object_type)) throw invalid('Tento typ položky nepatří do zápisníku.');
    const nb = await lockObject(tx, actor, input.notebook_id, min, 'notebook', 'share');
    if (nb.state === 'trashed') throw invalid('Zápisník je v koši.');
    return { workspace_id: nb.workspace_id as string, notebook_id: nb.id as string, parent: null };
  }
  const workspaceId = input.workspace_id ?? (await tx.one(sql`select personal_workspace_id as id from users where id = ${actor.userId}`))!.id;
  const ws = await lockObject(tx, actor, workspaceId, min, 'workspace', 'share');
  return { workspace_id: ws.id as string, notebook_id: input.object_type === 'note' ? await defaultNotebook(tx, ws.id) : null, parent: null };
}

const jsonString = (v: unknown) => json(v).replaceAll('\\u0000', '');

export async function createObject(tx: Tx, actor: Actor, input: ObjectInput, opts: { trusted?: boolean } = {}): Promise<Row> {
  if (actor.role === 'guest' && !opts.trusted) throw forbidden();
  const id = input.id ?? randomUUID();
  if (input.id && (await tx.one(sql`select 1 from objects where id = ${id}`))) throw new ApiError(409, 'already_exists', 'Položka s tímto ID už existuje.');
  const type = input.object_type;
  const at = type === 'workspace' ? { workspace_id: id, notebook_id: null, parent: null } : await place(tx, actor, input, !!opts.trusted);
  if ((input.knowledge_policy || input.ai_processing_policy) && !opts.trusted) await requirePolicyRight(tx, actor, at.workspace_id);
  const data = input.data ?? {};
  let knowledge = input.knowledge_policy ?? null;
  // A new notebook starts closed even when its workspace is open to integrations, unless the workspace says otherwise.
  if (type === 'notebook' && !knowledge) {
    knowledge = (await tx.one(sql`select data->>'default_knowledge_policy' as p from objects where id = ${at.workspace_id}`))?.p ?? 'private';
  }
  const title = (input.title ?? '').trim().slice(0, 1000);
  const o = (await tx.one(sql`insert into objects (id, object_type, workspace_id, notebook_id, parent_id, ancestor_ids, owner_id, title, data, knowledge_policy, ai_processing_policy, created_at, updated_at, updated_by)
    values (${id}, ${type}, ${at.workspace_id}, ${at.notebook_id}, ${at.parent?.id ?? null}, ${at.parent ? [at.parent.id, ...at.parent.ancestor_ids] : []}::uuid[],
      ${actor.userId}, ${title}, ${jsonString(data)}::jsonb, ${knowledge}, ${input.ai_processing_policy ?? null},
      coalesce(${input.created_at ?? null}::timestamptz, now()), coalesce(${input.updated_at ?? null}::timestamptz, now()), ${actor.userId}) returning *`))!;
  let markdown: string | undefined;
  let body = strings(data).join('\n');
  if (HAS_CONTENT.has(type)) {
    const doc = await claimFiles(tx, actor, o, sanitizeDoc(input.content_json ?? { type: 'doc', content: [{ type: 'paragraph' }] }));
    ({ markdown, plaintext: body } = await saveContent(tx, o, doc));
    await addVersion(tx, actor, o, title, doc);
  }
  o.content_hash = hashOf(type, title, data, markdown);
  await tx.run(sql`update objects set content_hash = ${o.content_hash} where id = ${id}`);
  if (input.tag_ids?.length) await setLinks(tx, o, 'tag', input.tag_ids);
  if (input.project_ids?.length) await setLinks(tx, o, 'project', input.project_ids);
  await reindex(tx, o, body);
  journal(tx, actor.userId, change(o, 'created', ['created', 'content', 'metadata']));
  return o;
}

async function requirePolicyRight(tx: Tx, actor: Actor, workspaceId: string) {
  await lockObject(tx, actor, workspaceId, MANAGE, 'workspace', 'share');
}

async function saveContent(tx: Tx, o: Row, doc: Node): Promise<{ markdown: string; plaintext: string }> {
  const markdown = toMarkdown(doc).replaceAll('\u0000', '');
  const plaintext = toPlaintext(doc);
  const refs = references(doc);
  await tx.run(sql`insert into contents (object_id, content_json, markdown, plaintext) values (${o.id}, ${jsonString(doc)}::jsonb, ${markdown}, ${plaintext})
    on conflict (object_id) do update set content_json = excluded.content_json, markdown = excluded.markdown, plaintext = excluded.plaintext`);
  await setLinks(tx, o, 'note_link', refs.noteIds);
  const counts = { todo_count: refs.todos, open_todo_count: refs.openTodos, word_count: plaintext ? plaintext.split(/\s+/).length : 0 };
  Object.assign(o.data, counts);
  await tx.run(sql`update objects set data = data || ${json(counts)}::jsonb where id = ${o.id}`);
  return { markdown, plaintext };
}

async function addVersion(tx: Tx, actor: Actor, o: Row, title: string, doc: Node): Promise<void> {
  const merged = await tx.run(sql`update versions set revision = ${o.revision}, title = ${title}, content_json = ${jsonString(doc)}::jsonb
    where object_id = ${o.id} and revision = (select max(revision) from versions where object_id = ${o.id})
      and author_id = ${actor.userId} and created_at > now() - make_interval(mins => ${VERSION_WINDOW_MIN})`);
  if (!merged) await tx.run(sql`insert into versions (object_id, revision, title, content_json, author_id) values (${o.id}, ${o.revision}, ${title}, ${jsonString(doc)}::jsonb, ${actor.userId})`);
}

export function checkRevision(o: Row, base: number | undefined): void {
  if (base !== undefined && base !== o.revision) {
    throw new ApiError(409, 'revision_conflict', 'Položku mezitím změnil někdo jiný.', { current_revision: o.revision, base_revision: base });
  }
}

export async function updateObject(tx: Tx, actor: Actor, id: string, patch: ObjectPatch, type?: ObjectType | ObjectType[]): Promise<Row> {
  let o = await lockObject(tx, actor, id, EDIT, type);
  checkRevision(o, patch.base_revision);
  if (o.state === 'trashed') throw invalid('Položka je v koši. Nejdřív ji obnov.');
  if (patch.content_json !== undefined && !HAS_CONTENT.has(o.object_type)) throw invalid('Tento typ položky nemá obsah poznámky.');

  const moving = (patch.notebook_id !== undefined && patch.notebook_id !== o.notebook_id)
    || (patch.parent_id !== undefined && patch.parent_id !== o.parent_id)
    || (patch.workspace_id != null && patch.workspace_id !== o.workspace_id);
  if (moving) {
    if (o.object_type === 'workspace') throw invalid('Prostor nejde přesunout.');
    if (o.object_type === 'notebook' && o.data.is_default && patch.workspace_id && patch.workspace_id !== o.workspace_id) throw invalid('Výchozí zápisník nejde přesunout do jiného prostoru.');
    const to = await place(tx, actor, {
      object_type: o.object_type,
      parent_id: patch.parent_id !== undefined ? patch.parent_id : patch.notebook_id !== undefined || patch.workspace_id ? null : o.parent_id,
      notebook_id: patch.notebook_id !== undefined ? patch.notebook_id : patch.workspace_id ? null : o.notebook_id,
      workspace_id: patch.workspace_id ?? o.workspace_id,
    }, false);
    if (to.workspace_id !== o.workspace_id && o.lvl < MANAGE) throw forbidden('Přesun do jiného prostoru smí jen vlastník nebo správce prostoru.');
    o = { ...(await relocate(tx, actor, o, to)), lvl: o.lvl };
  }

  const aspects = new Set<Aspect>();
  const title = patch.title !== undefined ? patch.title.trim().slice(0, 1000) : o.title;
  const data = patch.data ? { ...o.data, ...patch.data } : o.data;
  if (title !== o.title) aspects.add('content').add('metadata');
  if (patch.data && canonicalJson(data) !== canonicalJson(o.data)) aspects.add(HAS_CONTENT.has(o.object_type) || o.object_type === 'file' ? 'metadata' : 'content');

  for (const key of ['knowledge_policy', 'ai_processing_policy'] as const) {
    if (patch[key] === undefined || patch[key] === o[key]) continue;
    if (o.lvl < MANAGE) throw forbidden('Pravidla přístupu smí měnit jen vlastník nebo správce prostoru.');
    if (o.object_type === 'notebook_stack') throw invalid('Skupina zápisníků nemá vlastní pravidla.');
    if (o.object_type === 'workspace' && !patch[key]) throw invalid('Prostor musí mít pravidlo nastavené přímo.');
    aspects.add('policy');
  }
  if (patch.tag_ids && (await setLinks(tx, o, 'tag', patch.tag_ids))) aspects.add('metadata');
  if (patch.project_ids && (await setLinks(tx, o, 'project', patch.project_ids))) aspects.add('metadata');

  let doc: Node | undefined;
  const current = HAS_CONTENT.has(o.object_type) ? await tx.one(sql`select content_json, markdown, plaintext from contents where object_id = ${id}`) : undefined;
  let markdown = current?.markdown as string | undefined;
  let body: string = current ? current.plaintext : strings(data).join('\n');
  if (patch.content_json !== undefined) {
    const clean = sanitizeDoc(patch.content_json);
    if (canonicalJson(clean) !== canonicalJson(current!.content_json)) {
      doc = await claimFiles(tx, actor, o, clean);
      aspects.add('content');
    }
  }
  if (!aspects.size) return o;

  o.data = data;
  o = {
    ...(await tx.one(sql`update objects set title = ${title}, data = ${jsonString(data)}::jsonb,
      knowledge_policy = ${patch.knowledge_policy !== undefined ? patch.knowledge_policy : o.knowledge_policy},
      ai_processing_policy = ${patch.ai_processing_policy !== undefined ? patch.ai_processing_policy : o.ai_processing_policy},
      revision = revision + 1, content_revision = case when ${aspects.has('content')} then revision + 1 else content_revision end,
      updated_at = ${patch.updated_at ? sql`${patch.updated_at}::timestamptz` : raw('now()')}, updated_by = ${actor.userId}
      where id = ${id} returning *`))!,
    lvl: o.lvl,
  };
  if (doc) ({ markdown, plaintext: body } = await saveContent(tx, o, doc));
  if (aspects.has('content')) {
    if (current) await addVersion(tx, actor, o, title, doc ?? current.content_json);
    const sha = o.object_type === 'file' ? (await tx.one(sql`select sha256, text from files where object_id = ${id} and current`)) : undefined;
    if (sha) body = sha.text ?? '';
    o.content_hash = hashOf(o.object_type, title, data, markdown, sha?.sha256);
    await tx.run(sql`update objects set content_hash = ${o.content_hash} where id = ${id}`);
    await reindex(tx, o, body);
  }
  journal(tx, actor.userId, change(o, 'updated', [...aspects]));
  if (aspects.has('policy')) {
    await audit(tx, actor, 'policy.changed', id, { knowledge_policy: o.knowledge_policy, ai_processing_policy: o.ai_processing_policy });
    await journalDescendants(tx, actor, o, 'knowledge.policy_changed', ['policy']);
  }
  return o;
}

const descendantsOf = (o: Row): Sql =>
  o.object_type === 'workspace' ? sql`workspace_id = ${o.id} and id <> ${o.id}`
    : o.object_type === 'notebook' ? sql`notebook_id = ${o.id}`
      : sql`ancestor_ids @> array[${o.id}]::uuid[]`;

/** Tells readers that something above these objects changed what they may see. */
export async function journalDescendants(tx: Tx, actor: Actor, o: Row, event: string, aspects: Aspect[], includeSelf = false): Promise<void> {
  const rows = await tx.query(sql`select id, object_type, workspace_id, revision from objects where (${descendantsOf(o)} ${includeSelf ? sql`or id = ${o.id}` : empty}) and state <> 'deleted'`);
  journal(tx, actor.userId, ...rows.map((r) => change(r, event, aspects)));
}

const STATE_EVENT: Record<State, string> = { active: 'restored', archived: 'archived', trashed: 'trashed', deleted: 'deleted' };

export async function setState(tx: Tx, actor: Actor, id: string, state: State, type?: ObjectType | ObjectType[]): Promise<void> {
  const o = await lockObject(tx, actor, id, EDIT, type);
  if (o.state === state) return;
  const gone = state === 'trashed' || state === 'deleted';
  if (gone && o.object_type === 'workspace') {
    if (o.lvl < OWNER) throw forbidden('Prostor smí smazat jen jeho vlastník.');
    if (await tx.one(sql`select 1 from users where personal_workspace_id = ${id}`)) throw invalid('Osobní prostor nejde smazat.');
  }
  if (gone && o.object_type === 'notebook') {
    if (o.data.is_default) throw invalid('Výchozí zápisník nejde smazat.');
    if (o.lvl < MANAGE && o.owner_id !== actor.userId) throw forbidden();
  }
  if (state === 'deleted') {
    if (o.lvl < MANAGE && o.owner_id !== actor.userId) throw forbidden('Trvale smazat smí jen vlastník nebo správce prostoru.');
    await purge(tx, actor.userId, o);
    return;
  }
  if (state === 'trashed' && (o.object_type === 'tag' || o.object_type === 'notebook_stack')) {
    await purge(tx, actor.userId, o); // nothing to recover: notes and notebooks stay
    return;
  }
  if (o.state === 'trashed' && state === 'active') await rehome(tx, actor, o);
  const rows = await tx.query(sql`update objects set state = ${state}, trashed_at = ${state === 'trashed' ? sql`now()` : sql`null`},
      trashed_with = ${state === 'trashed' ? id : null}, revision = revision + 1, updated_by = ${actor.userId}
    where id = ${id} or (${descendantsOf(o)} and ${state === 'trashed' ? sql`state in ('active','archived')` : o.state === 'trashed' ? sql`trashed_with = ${id}` : sql`state = ${o.state}`})
    returning id, object_type, workspace_id, revision`);
  journal(tx, actor.userId, ...rows.map((r) => change(r, STATE_EVENT[state], ['state'])));
}

/** A restored item whose notebook or note is still in the trash gets a live place. */
async function rehome(tx: Tx, actor: Actor, o: Row): Promise<void> {
  const dead = await tx.one(sql`select 1 from objects where id = any (${[o.notebook_id, o.parent_id].filter(Boolean)}) and state in ('trashed','deleted')`);
  if (!dead) return;
  const notebook = IN_NOTEBOOK.has(o.object_type) ? await defaultNotebook(tx, o.workspace_id) : null;
  Object.assign(o, await relocate(tx, actor, o, { workspace_id: o.workspace_id, notebook_id: notebook, parent: null }));
}

/** Permanent deletion. Only the ID, type and place remain, as a tombstone for synchronisation. */
export async function purge(tx: Tx, userId: string | null, o: Row): Promise<void> {
  if (o.object_type === 'notebook_stack') {
    await tx.run(sql`update objects set parent_id = null, ancestor_ids = '{}', revision = revision + 1 where parent_id = ${o.id}`);
  }
  if (o.object_type === 'tag') {
    const parent = o.parent_id;
    await tx.run(sql`update objects set parent_id = ${parent}, ancestor_ids = array_remove(ancestor_ids, ${o.id}) where ancestor_ids @> array[${o.id}]::uuid[] and parent_id = ${o.id}`);
    await tx.run(sql`update objects set ancestor_ids = array_remove(ancestor_ids, ${o.id}) where ancestor_ids @> array[${o.id}]::uuid[]`);
  }
  if (o.object_type === 'tag' || o.object_type === 'project') {
    const touched = await tx.query(sql`update objects set revision = revision + 1 where id in (select from_id from links where to_id = ${o.id}) returning *`);
    journal(tx, userId, ...touched.map((t) => change(t, 'updated', ['metadata'])));
  }
  const keepsChildren = o.object_type === 'tag' || o.object_type === 'notebook_stack';
  const rows = await tx.query(sql`update objects set state = 'deleted', title = '', data = '{}', content_hash = '', trashed_at = coalesce(trashed_at, now()), revision = revision + 1, updated_at = now()
    where (id = ${o.id} ${keepsChildren ? empty : sql`or ${descendantsOf(o)}`}) and state <> 'deleted' returning id, object_type, workspace_id, revision`);
  const ids = rows.map((r) => r.id);
  for (const table of ['contents', 'versions', 'search_index', 'files', 'shares', 'shortcuts', 'reminders', 'notifications', 'integration_approvals']) {
    await tx.run(sql`delete from ${raw(table)} where object_id = any (${ids})`);
  }
  await tx.run(sql`delete from links where from_id = any (${ids}) or to_id = any (${ids})`);
  journal(tx, userId, ...rows.map((r) => change(r, 'deleted', ['state'])));
}

// ---------------------------------------------------------------- paging

export const SORTS = ['updated_at', 'created_at', 'title', 'due_at'] as const;

export async function page(db: Db, actor: Actor, opts: { filters: Sql[]; sort?: (typeof SORTS)[number] | undefined; direction?: 'asc' | 'desc' | undefined; cursor?: string | undefined; limit: number }) {
  const sort = opts.sort ?? 'updated_at';
  const desc = (opts.direction ?? (sort === 'title' || sort === 'due_at' ? 'asc' : 'desc')) === 'desc';
  const column = sort === 'title' ? raw(`(o.title collate "cs-x-icu")`) : sort === 'due_at' ? raw(`coalesce(o.data->>'due_at', '9999')`) : raw(`o.${sort}`);
  const filters = [...opts.filters];
  if (opts.cursor) {
    let at: [string, string];
    try {
      at = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString());
      if (typeof at[0] !== 'string' || !/^[0-9a-f-]{36}$/.test(at[1])) throw new Error();
    } catch {
      throw invalid('Neplatný ukazatel stránky.');
    }
    const value = sort === 'title' || sort === 'due_at' ? sql`${at[0]}::text` : sql`${at[0]}::timestamptz`;
    filters.push(sql`(${column}, o.id) ${raw(desc ? '<' : '>')} (${value}, ${at[1]}::uuid)`);
  }
  const dir = raw(desc ? 'desc' : 'asc');
  const items = await loadObjects(db, actor, { where: filters.length ? join(filters, ' and ') : sql`true`, order: sql`${column} ${dir}, o.id ${dir}`, limit: opts.limit + 1 });
  const more = items.length > opts.limit;
  if (more) items.pop();
  const last = items.at(-1);
  return {
    items,
    next_cursor: more && last ? Buffer.from(JSON.stringify([sort === 'due_at' ? (last.due_at ?? '9999') : last[sort], last.id])).toString('base64url') : null,
  };
}
