import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { indexText } from '../../src/lib/text.ts';

export type Row = Record<string, any>;
export type OpKind = 'create' | 'update' | 'state' | 'file';
export interface Op { seq: number; op_id: string; object_id: string; kind: OpKind; type: string; base: number | null; payload: Row; title: string; sent: number; local_revision: number; error: string | null }

const VERSION = 1;
const SCHEMA = `
create table meta (key text primary key, value text not null) without rowid;
create table objects (n integer primary key, id text not null unique, type text not null, workspace_id text not null, notebook_id text, parent_id text,
  state text not null, updated_at text not null, base integer not null, item text not null, content text);
create index objects_type on objects (type, state);
create index objects_parent on objects (parent_id);
create index objects_notebook on objects (notebook_id);
create virtual table fts using fts5 (title, body, content='', contentless_delete=1, tokenize='unicode61');
create table ops (seq integer primary key autoincrement, op_id text not null unique, object_id text not null, kind text not null, type text not null,
  base integer, payload text not null, title text not null, sent integer not null default 0, local_revision real not null default 0, error text);
create index ops_object on ops (object_id);
create table cache (path text primary key, body text not null, at integer not null);
create table uploads (id text primary key, data text not null, path text not null);
`;

/** Big fields live outside `item`, so lists of thousands of notes stay fast. */
const HEAVY = ['content_json', 'markdown', 'plaintext', 'text'] as const;

/** Revisions made on this computer are fractions above the last server revision, so they never look like a server one. */
const STEP = 1e6;
export const bump = (revision: number): number => (Math.round(revision * STEP) + 1) / STEP;

/** Local copy of everything the user may read, plus changes that wait for the server. */
export class Store {
  readonly db: DatabaseSync;
  private readonly prepared = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('pragma journal_mode = wal; pragma synchronous = normal; pragma secure_delete = on');
    const version = (this.db.prepare('pragma user_version').get() as Row).user_version;
    if (version === 0) this.db.exec(`begin; ${SCHEMA} pragma user_version = ${VERSION}; commit`);
    else if (version > VERSION) throw new Error('Data v počítači patří novější verzi aplikace. Nainstaluj novější ORCA NOTE.');
  }
  close(): void { this.db.close(); }

  private stmt(text: string) {
    let s = this.prepared.get(text);
    if (!s) this.prepared.set(text, (s = this.db.prepare(text)));
    return s;
  }
  all(text: string, ...args: SQLInputValue[]): Row[] { return this.stmt(text).all(...args) as Row[]; }
  one(text: string, ...args: SQLInputValue[]): Row | undefined { return this.stmt(text).get(...args) as Row | undefined; }
  run(text: string, ...args: SQLInputValue[]): number { return Number(this.stmt(text).run(...args).changes); }
  private depth = 0;
  transaction<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.db.exec('begin immediate');
    this.depth++;
    try {
      const out = fn();
      this.db.exec('commit');
      return out;
    } catch (err) {
      this.db.exec('rollback');
      throw err;
    } finally {
      this.depth--;
    }
  }

  // ------------------------------------------------------------- small values
  get<T>(key: string): T | undefined {
    const r = this.one('select value from meta where key = ?', key);
    return r ? (JSON.parse(r.value) as T) : undefined;
  }
  set(key: string, value: unknown): void {
    if (value === undefined) this.run('delete from meta where key = ?', key);
    else this.run('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value', key, JSON.stringify(value));
  }
  cached(path: string): string | undefined { return this.one('select body from cache where path = ?', path)?.body; }
  remember(path: string, body: string): void {
    this.run('insert into cache (path, body, at) values (?, ?, ?) on conflict (path) do update set body = excluded.body, at = excluded.at', path, body, Date.now());
  }

  // ------------------------------------------------------------- objects
  item(id: string): Row | undefined {
    const r = this.one('select item from objects where id = ?', id);
    return r && JSON.parse(r.item);
  }
  content(id: string): Row { return JSON.parse(this.one('select content from objects where id = ?', id)?.content ?? '{}'); }
  full(id: string): Row | undefined {
    const item = this.item(id);
    if (!item) return undefined;
    const { preview: _preview, ...rest } = item;
    return { ...rest, ...this.content(id) };
  }
  base(id: string): number { return this.one('select base from objects where id = ?', id)?.base ?? 0; }
  setBase(id: string, base: number): void { this.run('update objects set base = ? where id = ?', base, id); }
  items(type: string, state?: string): Row[] {
    const rows = state ? this.all('select item from objects where type = ? and state = ?', type, state) : this.all('select item from objects where type = ?', type);
    return rows.map((r) => JSON.parse(r.item));
  }
  children(id: string): Row[] {
    return this.all('select item from objects where parent_id = ? or notebook_id = ?', id, id).map((r) => JSON.parse(r.item));
  }

  /** Writes a whole object. `content` undefined keeps the stored big fields and the search index. */
  put(item: Row, content: Row | undefined, base: number): void {
    const old = this.one('select n, item from objects where id = ?', item.id);
    const values = [item.object_type, item.workspace_id, item.notebook_id ?? null, item.parent_id ?? null, item.state, item.updated_at, base, JSON.stringify(item)] as const;
    let n: number;
    if (old) {
      n = old.n;
      this.run('update objects set type = ?, workspace_id = ?, notebook_id = ?, parent_id = ?, state = ?, updated_at = ?, base = ?, item = ? where n = ?', ...values, n);
    } else {
      n = Number(this.stmt('insert into objects (id, type, workspace_id, notebook_id, parent_id, state, updated_at, base, item) values (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(item.id, ...values).lastInsertRowid);
    }
    if (content) this.run('update objects set content = ? where n = ?', JSON.stringify(content), n);
    if (old && !content && JSON.parse(old.item).title === item.title) return;
    const text = content ?? this.content(item.id);
    this.run('delete from fts where rowid = ?', n);
    const body = text.plaintext ?? text.text ?? Object.entries(item).filter(([k]) => /^(description|first_name|last_name|company|emails|phones|address|serial_number|manufacturer|model|location|attendees)$/.test(k)).map(([, v]) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''))).join(' ');
    this.run('insert into fts (rowid, title, body) values (?, ?, ?)', n, indexText(item.title ?? ''), indexText(body ?? ''));
  }
  /** Takes the server's version, unless a change made here still waits for sending. */
  accept(object: Row, force = false): void {
    if (!force && (this.pending(object.id) || object.revision < this.base(object.id))) return;
    const item: Row = { ...object };
    const content: Row = {};
    for (const key of HEAVY) if (key in item) { content[key] = item[key]; delete item[key]; }
    if (item.object_type === 'note' || item.object_type === 'template') item.preview = (content.plaintext ?? '').slice(0, 240);
    this.put(item, content, item.revision);
  }
  drop(id: string): void {
    const r = this.one('select n from objects where id = ?', id);
    if (!r) return;
    this.run('delete from fts where rowid = ?', r.n);
    this.run('delete from objects where n = ?', r.n);
  }

  // ------------------------------------------------------------- waiting changes
  private readonly toOp = (r: Row): Op => ({ ...r, payload: JSON.parse(r.payload) }) as Op;
  pending(id: string): boolean { return !!this.one('select 1 as x from ops where object_id = ? limit 1', id); }
  opsOf(id: string): Op[] { return this.all('select * from ops where object_id = ? order by seq', id).map(this.toOp); }
  waiting(): number { return this.one('select count(*) as n from ops where error is null')!.n; }
  failed(): Op[] { return this.all('select * from ops where error is not null order by seq').map(this.toOp); }
  /** The next changes to send. An object with a refused change waits for the user. */
  nextOps(limit = 100): Op[] {
    return this.all('select * from ops o where error is null and not exists (select 1 from ops e where e.object_id = o.object_id and e.error is not null) order by seq limit ?', limit).map(this.toOp);
  }
  addOp(op: Omit<Op, 'seq' | 'sent' | 'error' | 'op_id'> & { op_id: string }): void {
    this.run('insert into ops (op_id, object_id, kind, type, base, payload, title, local_revision) values (?, ?, ?, ?, ?, ?, ?, ?)',
      op.op_id, op.object_id, op.kind, op.type, op.base, JSON.stringify(op.payload), op.title, op.local_revision);
  }
  changeOp(seq: number, payload: Row, title: string, localRevision: number): void {
    this.run('update ops set payload = ?, title = ?, local_revision = ? where seq = ?', JSON.stringify(payload), title, localRevision, seq);
  }
  removeOp(seq: number): void { this.run('delete from ops where seq = ?', seq); }
}
