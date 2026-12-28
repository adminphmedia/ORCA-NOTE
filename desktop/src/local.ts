import { randomUUID } from 'node:crypto';
import { emptyDoc, references, sanitizeDoc, toMarkdown, toPlaintext, type Node } from '../../src/lib/richtext.ts';
import { snippet, stem, words } from '../../src/lib/text.ts';
import { bump, type Row, type Store } from './store.ts';

export interface Reply { status: number; body: unknown }
export class LocalError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const invalid = (m: string) => new LocalError(422, 'validation_failed', m);
const notFound = () => new LocalError(404, 'not_found', 'Položka neexistuje.');

export const TYPES: Record<string, string> = {
  'notebook-stacks': 'notebook_stack', notebooks: 'notebook', notes: 'note', templates: 'template', tags: 'tag', tasks: 'task',
  projects: 'project', contacts: 'contact', assets: 'asset', meetings: 'meeting', transcripts: 'transcript',
};
const collator = new Intl.Collator('cs');
const hasContent = (type: string) => type === 'note' || type === 'template';
let clock = 0;
/** Never repeats a value: items with the same `trashed_at` count as thrown away together. */
const now = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();
const unique = (ids: string[]) => [...new Set(ids)];

/** Same rule as the server (routes/content.ts): a finished repeating task moves to the next date. */
export function nextDue(due: string, rule: string, from = new Date()): string {
  const freq = /FREQ=(\w+)/.exec(rule)?.[1];
  const step = Number(/INTERVAL=(\d+)/.exec(rule)?.[1] ?? 1);
  const start = new Date(due);
  for (let i = 1; ; i++) {
    const d = new Date(start);
    if (freq === 'DAILY') d.setUTCDate(d.getUTCDate() + step * i);
    else if (freq === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7 * step * i);
    else {
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + (freq === 'YEARLY' ? 12 : 1) * step * i);
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      d.setUTCDate(Math.min(start.getUTCDate(), last));
    }
    if (d > from) return d.toISOString();
  }
}

/** Fields that point at other objects. A change of them must keep its place in the queue. */
const POINTERS = ['notebook_id', 'parent_id', 'workspace_id', 'tag_ids', 'project_ids'];

/**
 * Answers the same addresses as the server from the local copy. Changes go to a queue.
 * `undefined` means that the call only makes sense on the server.
 */
export class LocalApi {
  private readonly store: Store;
  /** Content sent to the server whose answer never came, by note. */
  readonly unanswered = new Map<string, unknown>();
  constructor(store: Store) { this.store = store; }

  handle(method: string, path: string, query: URLSearchParams, body: Row): Reply | undefined {
    const [head = '', id, action, ...rest] = path.split('/').filter(Boolean);
    if (rest.length) return undefined;
    const ok = (value: unknown, status = 200): Reply => ({ status, body: value });
    const type = TYPES[head] ?? (head === 'files' ? 'file' : undefined);
    if (method === 'GET') {
      if (head === 'workspaces' && !action) {
        if (id) return ok(this.get(id, 'workspace'));
        const items = this.store.items('workspace', 'active').sort((a, b) => Number(b.kind === 'personal') - Number(a.kind === 'personal') || collator.compare(a.title, b.title));
        return items.length ? ok({ items }) : undefined;
      }
      if (head === 'objects' && id && !action) return ok(this.get(id));
      if (head === 'trash' && !id) return ok(this.page(this.trash(), query));
      if (head === 'search' && !action) return ok(id === 'suggest' ? this.suggest(query) : this.search(query));
      if (head === 'notes' && id && action === 'backlinks') return ok({ items: this.backlinks(id) });
      if (!type || action || id === 'usage') return undefined;
      return ok(id ? this.get(id, type) : this.page(this.list(type, query), query));
    }
    return this.store.transaction(() => {
      if (method === 'POST' && head === 'objects') {
        const state = ({ trash: 'trashed', restore: 'active', archive: 'archived' } as Row)[action ?? ''];
        if (id && state) { this.setState(id, state); return ok({ ok: true }); }
        return id === 'bulk' ? ok(this.bulk(body)) : undefined;
      }
      if (!type) return undefined;
      if (method === 'POST' && type !== 'file') {
        if (!id) return ok(this.create(type, body), 201);
        const src = this.get(id, type);
        if (type === 'note' && action === 'copy') return ok(this.create('note', { notebook_id: body.notebook_id ?? src.notebook_id, title: body.title ?? `${src.title} (kopie)`, content_json: src.content_json, tag_ids: src.tag_ids }), 201);
        if (type === 'note' && action === 'save-as-template') return ok(this.create('template', { workspace_id: src.workspace_id, title: body.title ?? src.title, content_json: src.content_json }), 201);
        if (type === 'template' && action === 'use') return ok(this.create('note', { ...(body.notebook_id ? { notebook_id: body.notebook_id } : { workspace_id: src.workspace_id }), title: body.title ?? src.title, content_json: src.content_json }), 201);
        return undefined;
      }
      if (!id || action) return undefined;
      if (method === 'PATCH') return ok(this.update(id, type, body));
      if (method === 'DELETE') { this.setState(id, query.get('permanent') === 'true' ? 'deleted' : 'trashed'); return ok({ ok: true }); }
      return undefined;
    });
  }

  // ------------------------------------------------------------- reading
  /** Adds what the server computes from other objects. */
  private show(item: Row): Row {
    if (item.object_type === 'task') item.note_id = item.parent_id;
    if (item.object_type === 'notebook') item.note_count = this.store.one("select count(*) as n from objects where notebook_id = ? and type = 'note' and state = 'active'", item.id)!.n;
    if (hasContent(item.object_type)) {
      const files = this.store.all("select item from objects where parent_id = ? and type = 'file' and state in ('active', 'archived')", item.id).map((r) => JSON.parse(r.item) as Row).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      item.file_ids = files.map((f) => f.id);
      item.thumbnail_file_id = files.find((f) => f.mime_type.startsWith('image/'))?.id ?? null;
    }
    return item;
  }
  get(id: string, type?: string): Row {
    const o = this.store.full(id);
    if (!o || (type && o.object_type !== type)) throw notFound();
    if (o.object_type === 'file') o.text ??= null;
    return this.show(o);
  }

  private list(type: string, q: URLSearchParams): Row[] {
    const f = (key: string) => q.get(key) ?? undefined;
    let items = this.store.items(type, f('state') ?? 'active');
    const keep = (test: (o: Row) => boolean) => { items = items.filter(test); };
    for (const key of ['workspace_id', 'notebook_id', 'parent_id', 'owner_id', 'assignee_id', 'barcode', 'processing']) {
      const v = f(key);
      if (v !== undefined) keep((o) => o[key] === v);
    }
    if (f('note_id')) keep((o) => o.parent_id === f('note_id'));
    if (f('project_id')) keep((o) => o.project_ids.includes(f('project_id')));
    if (f('tag_id')) {
      const tags = this.tagTree(f('tag_id')!);
      keep((o) => o.tag_ids.some((t: string) => tags.has(t)));
    }
    if (f('pinned')) keep((o) => !!o.pinned === (f('pinned') === 'true'));
    if (f('done')) keep((o) => !!o.done === (f('done') === 'true'));
    if (f('unattached')) keep((o) => (o.parent_id === null) === (f('unattached') === 'true'));
    if (f('mime')) keep((o) => o.mime_type.startsWith(f('mime')));
    if (f('min_size')) keep((o) => o.size_bytes >= Number(f('min_size')));
    for (const [key, field] of [['due', 'due_at'], ['starts', 'starts_at']] as const) {
      const before = f(`${key}_before`);
      const after = f(`${key}_after`);
      if (before) keep((o) => o[field] && Date.parse(o[field]) < Date.parse(before));
      if (after) keep((o) => o[field] && Date.parse(o[field]) >= Date.parse(after));
    }
    const sort = f('sort') ?? 'updated_at';
    const sign = (f('direction') ?? (sort === 'title' || sort === 'due_at' ? 'asc' : 'desc')) === 'desc' ? -1 : 1;
    const value = (o: Row) => String(o[sort] ?? (sort === 'due_at' ? '9999' : ''));
    return items.sort((a, b) => sign * (sort === 'title' ? collator.compare(value(a), value(b)) : value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) || (a.id < b.id ? -1 : 1));
  }
  private page(items: Row[], q: URLSearchParams) {
    const start = Number(q.get('cursor') ?? 0) || 0;
    const end = start + Number(q.get('limit') ?? 50);
    return { items: items.slice(start, end).map((o) => this.show(o)), next_cursor: end < items.length ? String(end) : null };
  }
  private tagTree(id: string): Set<string> {
    const found = new Set([id]);
    const tags = this.store.items('tag');
    for (let size = 0; size !== found.size;) {
      size = found.size;
      for (const t of tags) if (found.has(t.parent_id)) found.add(t.id);
    }
    return found;
  }
  /** Items that went to the trash together with their notebook or note are not listed on their own. */
  private trash(): Row[] {
    const all = this.store.all("select item from objects where state = 'trashed'").map((r) => JSON.parse(r.item) as Row);
    const at = new Map(all.map((o) => [o.id, o.trashed_at]));
    return all.filter((o) => o.access !== 'read' && ![o.parent_id, o.notebook_id].some((p) => p && at.get(p) === o.trashed_at)).sort((a, b) => (a.trashed_at < b.trashed_at ? 1 : -1));
  }
  private backlinks(id: string): Row[] {
    this.get(id, 'note');
    return this.store.all("select id, content from objects where type = 'note' and state = 'active' and id <> ? and instr(content, ?) > 0", id, id)
      .filter((r) => references(JSON.parse(r.content).content_json).noteIds.includes(id)).map((r) => this.show(this.store.item(r.id)!));
  }

  private match(terms: string[], column?: 'title'): Map<string, number> {
    const q = terms.map((w) => `("st0${stem(w)}" OR "${w}"${w.length >= 3 ? '*' : ''})`).join(' AND ');
    return new Map(this.store.all('select o.id, bm25(fts, 5.0, 1.0) as score from fts join objects o on o.n = fts.rowid where fts match ?', column ? `${column} : (${q})` : q).map((r) => [r.id, -r.score]));
  }
  private suggest(q: URLSearchParams) {
    const types = q.get('types')?.split(',') ?? ['note', 'notebook', 'tag', 'file', 'project'];
    const terms = words(q.get('q') ?? '');
    const hits = terms.length ? [...this.match(terms, 'title').keys()] : undefined;
    const rows = hits ? hits.map((id) => this.store.item(id)!) : this.store.all("select item from objects where state = 'active' order by updated_at desc limit 200").map((r) => JSON.parse(r.item) as Row);
    return { items: rows.filter((o) => o.state === 'active' && types.includes(o.object_type)).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 15).map((o) => ({ id: o.id, object_type: o.object_type, title: o.title })) };
  }
  private search(q: URLSearchParams) {
    const text = q.get('q') ?? '';
    const terms: string[] = [];
    const tests: ((o: Row) => boolean)[] = [];
    const named = (type: string, value: string) => new Set(this.store.items(type).filter((o) => (value.endsWith('*') ? o.title.toLowerCase().startsWith(value.slice(0, -1).toLowerCase()) : o.title.toLowerCase() === value.toLowerCase())).map((o) => o.id));
    for (const [, minus, key, quoted, bare] of text.matchAll(/(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/gu)) {
      const value = (quoted ?? bare ?? '').trim();
      let test: ((o: Row) => boolean) | undefined;
      if (key === 'tag') { const ids = named('tag', value); test = (o) => o.tag_ids.some((t: string) => ids.has(t)); }
      else if (key === 'notebook') { const ids = named('notebook', value); test = (o) => ids.has(o.notebook_id); }
      else if (key === 'type') test = (o) => o.object_type === value;
      else if (key === 'intitle') { const hits = this.match(words(value), 'title'); test = (o) => hits.has(o.id); }
      else if (key === 'any' || key) throw invalid('Bez připojení umí hledání jen slova, tag:, notebook:, intitle: a type:.');
      else {
        const list = words(value);
        if (!list.length) continue;
        if (!minus) { terms.push(...list); continue; }
        const hits = this.match(list);
        test = (o) => hits.has(o.id);
      }
      const t = test;
      tests.push(minus ? (o) => !t(o) : t);
    }
    const types = q.get('types')?.split(',') ?? (/(^|\s)-?type:/.test(text) ? undefined : ['note', 'file']);
    const states = q.get('include_archived') === 'true' ? ['active', 'archived'] : ['active'];
    const eq = (key: string) => { const v = q.get(key); if (v) tests.push((o) => o[key] === v); };
    ['workspace_id', 'notebook_id', 'owner_id'].forEach(eq);
    if (q.get('tag_id')) tests.push((o) => o.tag_ids.includes(q.get('tag_id')));
    if (q.get('created_after')) tests.push((o) => Date.parse(o.created_at) >= Date.parse(q.get('created_after')!));
    if (q.get('created_before')) tests.push((o) => Date.parse(o.created_at) < Date.parse(q.get('created_before')!));
    if (q.get('has_files')) tests.push((o) => (this.show(o).file_ids?.length > 0) === (q.get('has_files') === 'true'));
    if (q.get('has_tasks')) tests.push((o) => (o.todo_count > 0 || !!this.store.one("select 1 as x from objects where parent_id = ? and type = 'task' and state = 'active'", o.id)) === (q.get('has_tasks') === 'true'));
    const scores = terms.length ? this.match(terms) : undefined;
    const rows = (scores ? [...scores.keys()].map((id) => this.store.item(id)!) : this.store.all("select item from objects where state in ('active', 'archived')").map((r) => JSON.parse(r.item) as Row))
      .filter((o) => states.includes(o.state) && (!types || types.includes(o.object_type)) && tests.every((t) => t(o)))
      .sort((a, b) => (scores?.get(b.id) ?? 0) - (scores?.get(a.id) ?? 0) || (a.updated_at < b.updated_at ? 1 : -1));
    const offset = Number(q.get('offset') ?? 0);
    const limit = Number(q.get('limit') ?? 30);
    return {
      items: rows.slice(offset, offset + limit).map((o) => {
        const content = this.store.content(o.id);
        const note = o.parent_id ? this.store.item(o.parent_id) : undefined;
        return { object: this.show(o), note: note?.object_type === 'note' ? { id: note.id, title: note.title } : null, snippet: snippet(content.plaintext ?? content.text ?? '', terms), score: scores?.get(o.id) ?? 0 };
      }),
      next_offset: offset + limit < rows.length ? offset + limit : null,
    };
  }

  // ------------------------------------------------------------- changes
  private me(): string { return this.store.get<Row>('me')?.id ?? '00000000-0000-0000-0000-000000000000'; }

  private defaultNotebook(workspace: string): Row {
    const list = this.store.items('notebook', 'active').filter((n) => n.workspace_id === workspace).sort((a, b) => Number(!!b.is_default) - Number(!!a.is_default) || (a.created_at < b.created_at ? -1 : 1));
    if (!list[0]) throw invalid('Prostor nemá žádný zápisník.');
    return list[0];
  }
  private place(type: string, input: Row): Row {
    const parent = input.parent_id ? this.store.item(input.parent_id) : undefined;
    if (input.parent_id && !parent) throw notFound();
    if (parent) return { box: parent, workspace_id: parent.workspace_id, notebook_id: parent.notebook_id, parent_id: parent.id };
    let notebook = input.notebook_id ? this.store.item(input.notebook_id) : undefined;
    if (input.notebook_id && notebook?.object_type !== 'notebook') throw notFound();
    const workspace = notebook?.workspace_id ?? input.workspace_id ?? this.store.get<Row>('me')?.personal_workspace_id;
    if (type === 'note') notebook ??= this.defaultNotebook(workspace);
    const box = notebook ?? this.store.item(workspace);
    if (!box) throw notFound();
    if (box.access === 'read') throw new LocalError(403, 'forbidden', 'Na tuto akci nemáš oprávnění.');
    return { box, workspace_id: workspace, notebook_id: notebook?.id ?? null, parent_id: null };
  }
  private body(content: unknown): { content: Row; counts: Row } {
    let doc: Node;
    try { doc = sanitizeDoc(content); } catch (err) { throw invalid((err as Error).message); }
    const plaintext = toPlaintext(doc);
    const refs = references(doc);
    return { content: { content_json: doc, markdown: toMarkdown(doc), plaintext }, counts: { preview: plaintext.slice(0, 240), todo_count: refs.todos, open_todo_count: refs.openTodos, word_count: plaintext ? plaintext.split(/\s+/).length : 0 } };
  }

  /** A new object in the local copy only; the caller queues the matching change. */
  draft(type: string, input: Row, extra: Row = {}): Row {
    const { box, ...at } = this.place(type, input);
    const { id = randomUUID(), title = '', tag_ids = [], project_ids = [], content_json, base_revision: _b, note_id: _n, workspace_id: _w, notebook_id: _nb, parent_id: _p, ...data } = input;
    if (this.store.item(id)) throw new LocalError(409, 'already_exists', 'Položka s tímto ID už existuje.');
    const at0 = now();
    const item: Row = {
      ...(type === 'task' ? { done: false, priority: 'normal' } : {}), ...data, ...extra, id, object_type: type, ...at, owner_id: this.me(), title: String(title).trim().slice(0, 1000), state: 'active', trashed_at: null,
      revision: bump(0), content_revision: bump(0), content_hash: '', created_at: at0, updated_at: at0, updated_by: this.me(), tag_ids: unique(tag_ids), project_ids: unique(project_ids), access: box.access,
      knowledge_policy: input.knowledge_policy ?? null, ai_processing_policy: input.ai_processing_policy ?? null,
      effective_knowledge_policy: input.knowledge_policy ?? (type === 'notebook' ? 'private' : box.effective_knowledge_policy), effective_requires_approval: box.effective_requires_approval, effective_ai_processing_policy: input.ai_processing_policy ?? box.effective_ai_processing_policy,
    };
    let content: Row = 'text' in item ? { text: item.text } : {};
    delete item.text;
    if (hasContent(type)) {
      const made = this.body(content_json ?? emptyDoc());
      content = made.content;
      Object.assign(item, made.counts);
    }
    this.store.put(item, content, 0);
    return item;
  }
  create(type: string, input: Row): Row {
    const item = this.draft(type, input);
    const { id: _i, base_revision: _b, note_id: _n, ...fields } = input;
    this.store.addOp({ op_id: randomUUID(), object_id: item.id, kind: 'create', type, base: null, payload: { ...fields, ...(type === 'task' ? { done: item.done, priority: item.priority } : {}) }, title: item.title, local_revision: item.revision });
    return this.get(item.id);
  }

  update(id: string, type: string, input: Row): Row {
    const old = this.store.item(id);
    if (!old || old.object_type !== type) throw notFound();
    if (old.access === 'read') throw new LocalError(403, 'forbidden', 'Na tuto akci nemáš oprávnění.');
    if (old.state === 'trashed') throw invalid('Položka je v koši. Nejdřív ji obnov.');
    const { base_revision, content_json, note_id: _n, id: _i, ...fields } = input;
    // The screen may already know a newer server version than the local copy, never an older one.
    if (typeof base_revision === 'number' && base_revision < old.revision) throw new LocalError(409, 'revision_conflict', 'Položku mezitím změnil někdo jiný.');
    if (type === 'task' && fields.done !== undefined && fields.done !== !!old.done) {
      fields.completed_at = fields.done ? now() : null;
      const due = fields.due_at ?? old.due_at;
      const rule = fields.repeat_rule !== undefined ? fields.repeat_rule : old.repeat_rule;
      if (fields.done && rule && due) Object.assign(fields, { done: false, due_at: nextDue(due, rule) });
    }
    const item: Row = { ...old, ...fields };
    if (['notebook_id', 'parent_id', 'workspace_id'].some((k) => k in fields && fields[k] !== old[k])) {
      const { box: _box, ...at } = this.place(type, { workspace_id: old.workspace_id, ...fields });
      Object.assign(item, at);
      for (const c of this.descendants(old)) this.store.put({ ...c, workspace_id: item.workspace_id, ...(type === 'notebook' ? {} : { notebook_id: item.notebook_id }) }, undefined, this.store.base(c.id));
    }
    if (typeof item.title === 'string') item.title = item.title.trim().slice(0, 1000);
    let content: Row | undefined;
    if (content_json !== undefined) {
      const made = this.body(content_json);
      content = made.content;
      Object.assign(item, made.counts);
    } else if ('text' in fields) content = { text: fields.text };
    delete item.text;
    item.revision = bump(Math.max(old.revision, typeof base_revision === 'number' ? base_revision : 0));
    if (content || fields.title !== undefined) item.content_revision = item.revision;
    item.updated_at = now();
    item.updated_by = this.me();
    const base = Math.max(this.store.base(id), Math.floor(base_revision ?? 0));
    this.store.put(item, content, base);

    const change: Row = { ...fields, ...(content_json !== undefined ? { content_json } : {}) };
    const queue = this.store.opsOf(id);
    const last = queue.at(-1);
    const sent = this.unanswered.get(id);
    if (last && !last.sent && !last.error && (last.kind === 'create' || last.kind === 'update') && !POINTERS.some((k) => k in change)) {
      this.store.changeOp(last.seq, { ...last.payload, ...change }, item.title, item.revision);
    } else {
      this.store.addOp({ op_id: randomUUID(), object_id: id, kind: 'update', type, base: queue.length ? null : base, payload: { ...change, ...(sent !== undefined ? { _sent: sent } : {}) }, title: item.title, local_revision: item.revision });
      this.unanswered.delete(id);
    }
    return this.get(id);
  }

  private descendants(o: Row): Row[] {
    const out: Row[] = [];
    const visit = (id: string) => { for (const c of this.store.children(id)) if (!out.some((x) => x.id === c.id)) { out.push(c); visit(c.id); } };
    visit(o.id);
    return out;
  }
  setState(id: string, state: string): void {
    const o = this.store.item(id);
    if (!o) throw notFound();
    if (o.state === state) return;
    if (o.access === 'read') throw new LocalError(403, 'forbidden', 'Na tuto akci nemáš oprávnění.');
    if (o.object_type === 'workspace') throw new LocalError(503, 'unavailable', 'Pracovní prostor jde smazat jen s připojením.');
    const gone = state === 'trashed' || state === 'deleted';
    if (gone && o.is_default) throw invalid('Výchozí zápisník nejde smazat.');
    const loose = o.object_type === 'tag' || o.object_type === 'notebook_stack';
    if (state === 'deleted' || (gone && loose)) {
      if (loose) for (const c of this.store.children(id)) this.store.put({ ...c, parent_id: o.parent_id }, undefined, this.store.base(c.id));
      else for (const c of this.descendants(o)) this.store.drop(c.id);
      if (o.object_type === 'tag') {
        for (const r of this.store.all('select item from objects where instr(item, ?) > 0', id)) {
          const x = JSON.parse(r.item) as Row;
          if (x.tag_ids.includes(id)) this.store.put({ ...x, tag_ids: x.tag_ids.filter((t: string) => t !== id) }, undefined, this.store.base(x.id));
        }
      }
      this.store.drop(id);
    } else {
      const at = state === 'trashed' ? now() : null;
      const moved = this.descendants(o).filter((c) => (state === 'trashed' ? c.state !== 'trashed' : o.state === 'trashed' ? c.state === 'trashed' && c.trashed_at === o.trashed_at : c.state === o.state));
      const lost = o.state === 'trashed' && state === 'active' && [o.notebook_id, o.parent_id].some((p) => p && this.store.item(p)?.state !== 'active' && this.store.item(p)?.state !== 'archived');
      const home = lost ? { parent_id: null, notebook_id: o.object_type === 'note' || o.object_type === 'file' ? this.defaultNotebook(o.workspace_id).id : null } : {};
      for (const x of [{ ...o, ...home }, ...moved.map((c) => (lost ? { ...c, notebook_id: home.notebook_id } : c))]) this.store.put({ ...x, state, trashed_at: at }, undefined, this.store.base(x.id));
    }
    this.store.addOp({ op_id: randomUUID(), object_id: id, kind: 'state', type: o.object_type, base: null, payload: { state }, title: o.title, local_revision: o.revision });
  }
  private bulk(body: Row) {
    const tags: string[] = body.tag_ids ?? [];
    return {
      results: unique(body.ids ?? []).map((id) => {
        try {
          const o = this.store.item(id);
          if (!o) throw notFound();
          if (body.action === 'move') this.update(id, o.object_type, { notebook_id: body.notebook_id });
          else if (body.action === 'add_tags') this.update(id, o.object_type, { tag_ids: unique([...o.tag_ids, ...tags]) });
          else if (body.action === 'remove_tags') this.update(id, o.object_type, { tag_ids: o.tag_ids.filter((t: string) => !tags.includes(t)) });
          else this.setState(id, ({ trash: 'trashed', restore: 'active', archive: 'archived', delete: 'deleted' } as Row)[body.action]);
          return { id, ok: true };
        } catch (err) {
          if (!(err instanceof LocalError)) throw err;
          return { id, ok: false, error: err.message };
        }
      }),
    };
  }
}
