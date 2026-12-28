import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LocalApi, LocalError, TYPES } from './local.ts';
import { Store, type Op, type Row } from './store.ts';

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface Account { server: string; token: string; device_id: string; device_name: string; email: string }
export interface Status { state: 'online' | 'offline' | 'syncing' | 'signed_out'; waiting: number; failed: number; progress: number | null }
export interface Hooks {
  status?: (s: Status) => void;
  changed?: () => void;
  /** The server refused this computer: `revoked` also asks for the local data to be erased. */
  signedOut?: (reason: 'revoked' | 'expired') => void;
  conflict?: (title: string) => void;
  notification?: (n: Row) => void;
}
interface Options { dir: string; account: Account; fetch: Fetch; hooks?: Hooks; retry?: number }

const PART = 5 * 1024 * 1024;
const JSON_TIMEOUT = 20_000;
/** The server pings every 25 seconds, so a longer silence means a dead connection. */
const SILENCE = 60_000;
/** Answers worth keeping for work without a connection, beyond the synchronised objects. */
const KEEP = /^\/(me|system\/info|workspaces(\/[\w-]+\/members)?|shortcuts|reminders|notifications|saved-searches|notes\/[\w-]+\/versions(\/\d+)?|files\/[\w-]+\/versions|files\/usage|objects\/[\w-]+\/shares|shared-with-me|shared-by-me|transfers)$/;
const WARM = ['/me', '/system/info', '/workspaces', '/shortcuts', '/reminders', '/notifications', '/saved-searches', '/shared-with-me'];
const INLINE = /^(image\/(png|jpeg|gif|webp|bmp)|application\/pdf|audio\/|video\/|text\/plain)/;

export class Offline extends Error { override name = 'Offline'; }
class SignedOut extends Error {}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const failure = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
/** Key order must not matter when two documents are compared. */
const canonical = (v: any): string => (Array.isArray(v) ? `[${v.map(canonical).join()}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join()}}` : JSON.stringify(v ?? null));

/**
 * Stands between the screens and the server. With a connection it passes requests on and keeps the
 * local copy fresh; without one it answers from the copy and queues the changes.
 */
export class Engine {
  readonly store: Store;
  readonly local: LocalApi;
  readonly account: Account;
  private readonly dir: string;
  private readonly fetch: Fetch;
  private readonly hooks: Hooks;
  private readonly retry: number;
  private state: Status['state'] = 'offline';
  private progress: number | null = null;
  private stopped = false;
  private stop = new AbortController();
  private link = new AbortController();
  private wake: (() => void) | undefined;
  private listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
  /** Server revisions of changes made here, by object and by the local revision the screens still remember. */
  private readonly revisions = new Map<string, Map<number, number>>();

  constructor(o: Options) {
    this.dir = o.dir;
    this.account = o.account;
    this.fetch = o.fetch;
    this.hooks = o.hooks ?? {};
    this.retry = o.retry ?? 10_000;
    for (const d of ['files', 'tmp']) mkdirSync(join(o.dir, d), { recursive: true });
    this.store = new Store(join(o.dir, 'orca-note.db'));
    this.local = new LocalApi(this.store);
  }

  // ------------------------------------------------------------- state
  status(): Status { return { state: this.state, waiting: this.store.waiting(), failed: this.store.failed().length, progress: this.progress }; }
  private report(): void { if (!this.stopped) this.hooks.status?.(this.status()); }
  private setState(state: Status['state']): void {
    if (this.state === state) return;
    this.state = state;
    this.report();
  }
  private goOffline(): void {
    if (this.state === 'signed_out') return;
    this.setState('offline');
    this.link.abort();
  }
  private changed(): void {
    const data = new TextEncoder().encode('event: changed\ndata: {}\n\n');
    for (const l of this.listeners) try { l.enqueue(data); } catch { this.listeners.delete(l); }
    this.hooks.changed?.();
  }
  /** Tries the connection now, for example after the computer wakes up. */
  kick(): void { this.wake?.(); }

  start(): void { void this.run(); }
  async close(): Promise<void> {
    this.stopped = true;
    this.stop.abort();
    this.link.abort();
    this.wake?.();
    await this.syncing?.catch(() => {});
    await this.downloading?.catch(() => {});
    this.store.close();
  }

  private async run(): Promise<void> {
    while (!this.stopped && this.state !== 'signed_out') {
      try {
        await this.connected();
      } catch (err) {
        if (err instanceof SignedOut) return;
        if (!(err instanceof Offline) && !this.link.signal.aborted && !this.stopped) console.error('Synchronizace:', err);
      }
      if (this.stopped || this.status().state === 'signed_out') return;
      if (!this.clean) this.goOffline();
      const wait = this.clean ? 100 : this.retry;
      this.clean = false;
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, wait); this.wake = () => { clearTimeout(t); resolve(); }; });
      this.wake = undefined;
    }
  }
  private clean = false;

  /** One connection: opens the live channel, evens out both sides and then follows the channel. */
  private async connected(): Promise<void> {
    this.link = new AbortController();
    const link = this.link;
    const events = await this.call('/events', { signal: link.signal });
    if (!events.ok || !events.body) throw await this.refused(events);
    if (this.store.waiting() || !this.store.get('cursor')) this.setState('syncing');
    // Nothing is stored yet, so the screens may talk to the server right away.
    if (!this.store.waiting()) this.setState('online');
    // The account comes before the content: without it nothing could be created offline.
    const first = !this.store.get('me');
    if (first) await this.warm();
    await this.sync();
    if (!first) void this.warm();
    const reader = events.body.getReader();
    link.signal.addEventListener('abort', () => void reader.cancel().catch(() => {}), { once: true });
    const decoder = new TextDecoder();
    let silence: NodeJS.Timeout | undefined;
    let buffer = '';
    try {
      for (;;) {
        clearTimeout(silence);
        silence = setTimeout(() => link.abort(), SILENCE);
        const { done, value } = await reader.read();
        if (link.signal.aborted) throw new Offline();
        if (done) { this.clean = true; return; }
        buffer += decoder.decode(value, { stream: true });
        const hit = buffer.includes('event: changed');
        buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
        if (hit) await this.sync();
      }
    } finally {
      clearTimeout(silence);
    }
  }

  // ------------------------------------------------------------- talking to the server
  private async call(path: string, init: RequestInit & { timeout?: number } = {}): Promise<Response> {
    const { timeout, signal, headers, ...rest } = init;
    const timer = new AbortController();
    const t = setTimeout(() => timer.abort(), timeout ?? JSON_TIMEOUT);
    const signals = [this.stop.signal, timer.signal, ...(signal ? [signal] : [])];
    try {
      return await this.fetch(`${this.account.server}/api/v1${path}`, { ...rest, redirect: 'error', credentials: 'omit', headers: { ...(headers as Record<string, string>), authorization: `Bearer ${this.account.token}` }, signal: AbortSignal.any(signals) });
    } catch {
      throw new Offline();
    } finally {
      clearTimeout(t);
    }
  }
  /** Finds out why an answer failed. Anything that did not come from ORCA NOTE itself counts as no connection. */
  private async refused(res: Response): Promise<Error & { status?: number; code?: string }> {
    const error = ((await res.json().catch(() => null)) as Row | null)?.error;
    if (!error) return new Offline();
    if (res.status === 401) {
      const reason = error.code === 'device_revoked' ? 'revoked' : 'expired';
      if (this.state !== 'signed_out') {
        this.setState('signed_out');
        this.link.abort();
        this.hooks.signedOut?.(reason);
      }
      return new SignedOut();
    }
    if (error.code === 'updating' || error.code === 'rate_limited' || res.status >= 500) return new Offline();
    return Object.assign(new Error(error.message ?? 'Server požadavek odmítl.'), { status: res.status, code: error.code as string });
  }
  private async json<T = Row>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.call(path, init);
    if (!res.ok) throw await this.refused(res);
    try { return (await res.json()) as T; } catch { throw new Offline(); }
  }
  private post<T = Row>(path: string, body: unknown): Promise<T> {
    return this.json<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  // ------------------------------------------------------------- synchronisation
  private syncing: Promise<void> | undefined;
  private again = false;
  sync(): Promise<void> {
    if (this.syncing) { this.again = true; return this.syncing; }
    this.syncing = (async () => {
      let touched = false;
      do {
        this.again = false;
        do await this.push(); while (this.store.nextOps(1).length);
        touched = (await this.pull()) || touched;
      } while (this.again || this.store.nextOps(1).length);
      const back = this.state !== 'online';
      this.setState('online');
      this.report();
      if (touched || back) this.changed();
    })().finally(() => { this.syncing = undefined; });
    void this.syncing.then(() => this.download(), () => {});
    return this.syncing;
  }

  private async push(): Promise<void> {
    for (;;) {
      const [first, ...rest] = this.store.nextOps();
      if (!first) return;
      if (first.kind === 'file') { await this.pushFile(first); continue; }
      const alone = (op: Op) => op.kind === 'update' && op.payload.content_json !== undefined;
      const batch = [first];
      let size = JSON.stringify(first.payload).length;
      if (!alone(first)) {
        for (const op of rest) {
          size += JSON.stringify(op.payload).length;
          if (op.kind === 'file' || alone(op) || size > 4e6 || batch.some((b) => b.object_id === op.object_id)) break;
          batch.push(op);
        }
      }
      await this.send(batch);
    }
  }

  private async send(batch: Op[]): Promise<void> {
    const operations: Row[] = [];
    for (const op of batch) {
      const common = { op: op.kind, op_id: op.op_id, id: op.object_id };
      const { _sent, ...fields } = op.payload;
      if (op.kind === 'create') operations.push({ ...common, object_type: op.type, fields });
      else if (op.kind === 'state') operations.push({ ...common, state: fields.state });
      else operations.push({ ...common, base_revision: await this.baseFor(op), fields });
    }
    for (const op of batch) this.store.run('update ops set sent = 1 where seq = ?', op.seq);
    let results: Row[];
    try {
      results = (await this.post('/sync/push', { operations })).results;
    } catch (err) {
      const { status, message } = err as { status?: number; message: string };
      if (status === undefined) throw err;
      if (batch.length > 1) { for (const op of batch) await this.send([op]); return; }
      this.fail(batch[0]!, status === 413 ? 'Položka je na odeslání příliš velká.' : message);
      return;
    }
    for (const [i, op] of batch.entries()) await this.settle(op, results[i]!);
    this.report();
  }

  /**
   * The revision a text change builds on. The server compares whole revisions, but a new tag or another
   * notebook is no reason for a second copy of the note, so only a newer text counts as a conflict.
   */
  private async baseFor(op: Op): Promise<number> {
    const base = op.base ?? this.store.base(op.object_id);
    if (op.payload.content_json === undefined || op.sent) return base;
    const res = await this.call(`/${op.type === 'template' ? 'templates' : 'notes'}/${op.object_id}`);
    if (res.status === 404) return base;
    if (!res.ok) throw await this.refused(res);
    const server = (await res.json().catch(() => { throw new Offline(); })) as Row;
    const mine = op.payload._sent !== undefined && canonical(server.content_json) === canonical(op.payload._sent);
    return mine || server.content_revision <= base ? server.revision : base;
  }

  private async settle(op: Op, r: Row): Promise<void> {
    const gone = op.kind === 'state' && r.error?.code === 'not_found';
    const twice = op.kind === 'create' && r.error?.code === 'already_exists';
    if (r.status === 'rejected' && !gone && !twice) return this.fail(op, r.error.message);
    this.store.transaction(() => {
      this.store.removeOp(op.seq);
      if (typeof r.revision === 'number') {
        this.store.setBase(op.object_id, r.revision);
        if (r.status === 'ok') this.settled(op, r.revision);
      }
      if (r.status === 'conflict_copy') {
        // Text written after the refused change belongs to the copy as well.
        for (const later of this.store.opsOf(op.object_id)) if (later.payload.content_json !== undefined && later.kind === 'update') this.store.run('update ops set object_id = ?, base = 1 where seq = ?', r.copy_id, later.seq);
      }
    });
    if (r.status === 'conflict_copy') this.hooks.conflict?.(op.title);
    if (r.status === 'conflict_copy' || twice) await this.refetch(op.object_id);
  }
  private settled(op: Op, revision: number): void {
    const map = this.revisions.get(op.object_id) ?? new Map<number, number>();
    this.revisions.set(op.object_id, map.set(op.local_revision, revision));
  }
  private fail(op: Op, message: string): void {
    this.store.run('update ops set error = ?, sent = 0 where seq = ?', message, op.seq);
    this.report();
  }
  /** Replaces the local version with the server's one. */
  private async refetch(id: string): Promise<void> {
    if (this.store.pending(id)) return;
    const res = await this.call(`/objects/${id}`);
    if (res.status === 404) return this.store.transaction(() => this.store.drop(id));
    if (!res.ok) throw await this.refused(res);
    const object = (await res.json()) as Row;
    this.store.transaction(() => { if (!this.store.pending(id)) this.store.accept(object, true); });
  }

  private async pull(): Promise<boolean> {
    const cursor = this.store.get<string>('cursor');
    if (!cursor) return this.snapshot();
    let at = cursor;
    let touched = false;
    for (;;) {
      let page: Row;
      try {
        page = await this.json(`/sync/changes?cursor=${encodeURIComponent(at)}`);
      } catch (err) {
        const { status } = err as { status?: number };
        // 410: the server was restored from a backup or this computer was away for too long.
        if (status === 410 || status === 400) return this.snapshot();
        throw err;
      }
      this.store.transaction(() => {
        for (const o of page.items) this.store.accept(o);
        for (const id of page.removed) if (!this.store.pending(id)) this.store.drop(id);
        this.store.set('cursor', page.next_cursor);
      });
      touched ||= page.items.length > 0 || page.removed.length > 0;
      at = page.next_cursor;
      if (!page.has_more) return touched;
    }
  }
  private async snapshot(): Promise<boolean> {
    this.progress = 0;
    this.report();
    try {
      const seen = new Set<string>();
      let page: Row | undefined;
      do {
        const p: Row = await this.json(`/sync/snapshot?${page ? `page=${encodeURIComponent(page.next_page)}` : 'limit=200'}`);
        this.store.transaction(() => { for (const o of p.items) { seen.add(o.id); this.store.accept(o, !this.store.pending(o.id)); } });
        this.progress = seen.size;
        this.report();
        page = p;
      } while (page.next_page);
      const cursor = page.cursor;
      this.store.transaction(() => {
        for (const { id } of this.store.all('select id from objects')) if (!seen.has(id) && !this.store.pending(id)) this.store.drop(id);
        this.store.set('cursor', cursor);
      });
      return true;
    } finally {
      this.progress = null;
      this.report();
    }
  }
  /** Loads small lists that the change feed does not carry. */
  private async warm(): Promise<void> {
    const paths = [...WARM];
    for (const path of paths) {
      const res = await this.call(path).catch(() => undefined);
      if (!res || this.stopped) return;
      if (!res.ok) continue;
      const text = await res.text().catch(() => '');
      if (!text || this.stopped) return;
      this.store.remember(path, text);
      if (path === '/me') this.store.set('me', JSON.parse(text));
      if (path === '/workspaces') paths.push(...(JSON.parse(text).items as Row[]).map((w) => `/workspaces/${w.id}/members`));
      if (path === '/notifications') this.notify(JSON.parse(text).items);
    }
  }
  private notify(items: Row[]): void {
    const last = this.store.get<string>('notified_at');
    const newest = items.map((n) => n.created_at as string).sort().at(-1);
    if (last !== undefined) for (const n of items) if (n.created_at > last && !n.read_at) this.hooks.notification?.(n);
    if (newest && (last === undefined || newest > last)) this.store.set('notified_at', newest);
    else if (last === undefined) this.store.set('notified_at', '');
  }
  async checkNotifications(): Promise<void> {
    if (this.state !== 'online') return;
    const res = await this.call('/notifications').catch(() => undefined);
    if (res?.ok) this.notify(((await res.json().catch(() => ({ items: [] }))) as Row).items);
  }

  // ------------------------------------------------------------- requests of the screens
  /** Answers one request. Throws `Offline` when it needs the server and there is no connection. */
  async handle(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array): Promise<Response> {
    const [path = '', search = ''] = url.split('?');
    const query = new URLSearchParams(search);
    if (path === '/events') return this.events();
    const file = method === 'GET' ? /^\/files\/([\w-]+)\/(content|thumbnail)$/.exec(path) : null;
    if (file) {
      const own = await this.localFile(file[1]!, file[2] as 'content' | 'thumbnail', query, headers.range);
      if (own) return own;
    }
    let data: Row = {};
    let sent = body;
    if (body && (headers['content-type'] ?? '').includes('json')) {
      try { data = JSON.parse(new TextDecoder().decode(body)); } catch { return failure(400, 'bad_request', 'Požadavek nejde zpracovat.'); }
      const id = path.split('/')[2];
      if (method === 'PATCH' && id && typeof data.base_revision === 'number' && !Number.isInteger(data.base_revision)) data.base_revision = this.revisions.get(id)?.get(data.base_revision) ?? data.base_revision;
      if (method === 'POST' && TYPES[path.slice(1)]) data.id ??= randomUUID();
      const forServer = method === 'PATCH' && data.base_revision !== undefined ? { ...data, base_revision: Math.floor(data.base_revision) } : data;
      sent = new TextEncoder().encode(JSON.stringify(forServer));
    }
    if (this.state === 'online' && !this.uploadHere(path)) {
      try {
        return await this.forward(method, url, path, headers, sent, data);
      } catch (err) {
        if (!(err instanceof Offline)) throw err;
        this.goOffline();
        // The change may have reached the server. The screens try again and the queue recognises it.
        const note = /^\/notes\/([\w-]+)$/.exec(path);
        if (method === 'PATCH' && note && data.content_json !== undefined) this.local.unanswered.set(note[1]!, data.content_json);
      }
    }
    try {
      const answer = this.upload(method, path, query, data, body) ?? this.local.handle(method, path, query, data);
      if (answer) {
        if (method !== 'GET') { this.report(); this.changed(); }
        return json(answer.body, answer.status);
      }
    } catch (err) {
      if (err instanceof LocalError) return failure(err.status, err.code, err.message);
      throw err;
    }
    // The screens take a failed refresh of this address as "disconnected", but need one answer to draw the menu.
    if (path === '/system/info' && this.greeted) throw new Offline();
    const kept = method === 'GET' ? this.store.cached(url) : undefined;
    if (path === '/system/info' && kept !== undefined) { this.greeted = true; setTimeout(() => { if (!this.stopped) this.changed(); }, 1500); }
    if (kept !== undefined) return new Response(kept, { headers: { 'content-type': 'application/json; charset=utf-8' } });
    throw new Offline();
  }

  private greeted = false;
  /** A page has just been opened and holds no data yet. */
  pageOpened(): void { this.greeted = false; }

  private async forward(method: string, url: string, path: string, headers: Record<string, string>, body: Uint8Array | undefined, data: Row): Promise<Response> {
    const pass: Record<string, string> = {};
    for (const h of ['content-type', 'range', 'if-none-match', 'x-share-password']) if (headers[h]) pass[h] = headers[h];
    const res = await this.call(url, { method, headers: pass, timeout: body && body.length > 1e6 ? 180_000 : JSON_TIMEOUT, ...(body?.length ? { body: body as BodyInit } : {}) });
    const out = new Headers();
    for (const h of ['content-type', 'content-length', 'content-range', 'content-disposition', 'accept-ranges', 'etag', 'cache-control', 'content-security-policy', 'x-content-type-options', 'retry-after']) {
      const v = res.headers.get(h);
      if (v && !(h === 'content-length' && res.headers.get('content-encoding'))) out.set(h, v);
    }
    if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
      if (res.status >= 500) throw new Offline();
      return new Response([204, 304].includes(res.status) ? null : res.body, { status: res.status, headers: out });
    }
    // A file named .json is content, not an answer.
    if (/^\/(files|exports)\/[\w-]+\/(content|download)$/.test(path)) return new Response(res.body, { status: res.status, headers: out });
    const text = await res.text().catch(() => { throw new Offline(); });
    out.delete('content-length');
    if (res.status === 401) await this.refused(new Response(text, { status: 401 }));
    if (res.ok) this.learn(method, url, path, text, data);
    return new Response(text, { status: res.status, headers: out });
  }
  /** Keeps answers that will be useful without a connection. */
  private learn(method: string, url: string, path: string, text: string, _data: Row): void {
    if (this.stopped) return;
    if (method === 'GET' && KEEP.test(path)) {
      this.store.remember(url, text);
      if (path === '/me') this.store.set('me', JSON.parse(text));
    }
    const one = /^\/([\w-]+)(\/[\w-]+)?$/.exec(path);
    if (one && TYPES[one[1]!] && (one[2] ? method === 'GET' || method === 'PATCH' : method === 'POST')) {
      const o = JSON.parse(text) as Row;
      if (o.id && o.object_type) this.store.transaction(() => this.store.accept(o));
    }
  }

  private events(): Response {
    let own: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => { own = c; this.listeners.add(c); c.enqueue(new TextEncoder().encode('retry: 2000\n\n')); },
      cancel: () => { this.listeners.delete(own); },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }

  // ------------------------------------------------------------- files
  blob(name: string): string { return join(this.dir, 'files', name); }
  /** Path of a downloaded file, fetching it first when needed. */
  async fetchFile(id: string): Promise<{ path: string; filename: string; mime: string }> {
    const f = this.store.item(id);
    if (f?.object_type !== 'file') throw new Error('Soubor v tomto počítači není.');
    if (!existsSync(this.blob(f.sha256))) await this.downloadOne(f);
    return { path: this.blob(f.sha256), filename: f.filename, mime: f.mime_type };
  }
  private async localFile(id: string, what: 'content' | 'thumbnail', query: URLSearchParams, range?: string): Promise<Response | undefined> {
    const f = this.store.item(id);
    if (!f || f.object_type !== 'file' || query.get('version')) return undefined;
    const thumb = what === 'thumbnail';
    let path = this.blob(thumb ? `${f.sha256}.nahled` : f.sha256);
    let mime: string = f.mime_type;
    if (!existsSync(path)) {
      // A picture added without a connection has no thumbnail yet; the original does the same service.
      if (!thumb || f.has_thumbnail || !INLINE.test(mime) || !mime.startsWith('image/') || !existsSync((path = this.blob(f.sha256)))) return undefined;
    } else if (thumb) mime = 'image/webp';
    const size = statSync(path).size;
    const inline = (thumb || query.get('inline') === 'true') && INLINE.test(mime);
    const headers: Record<string, string> = {
      'content-type': mime.startsWith('text/') ? 'text/plain; charset=utf-8' : /^[\w.+-]+\/[\w.+-]+$/.test(mime) && mime !== 'image/svg+xml' ? mime : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; sandbox",
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'accept-ranges': 'bytes',
    };
    const m = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
    let start = 0;
    let end = size - 1;
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      if (m[1] && m[2]) end = Math.min(Number(m[2]), end);
      if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      headers['content-range'] = `bytes ${start}-${end}/${size}`;
    }
    const body = size ? (Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream) : null;
    return new Response(body, { status: headers['content-range'] ? 206 : 200, headers: { ...headers, 'content-length': String(size ? end - start + 1 : 0) } });
  }

  /** Largest file kept for work without a connection, in bytes; null keeps everything. */
  get fileLimit(): number | null { return this.store.get<number | null>('file_limit') === undefined ? 50 * 1024 * 1024 : this.store.get<number | null>('file_limit')!; }
  set fileLimit(v: number | null) { this.store.set('file_limit', v); void this.download(); }

  private async save(path: string, name: string, sha?: string): Promise<void> {
    const res = await this.call(path);
    if (!res.ok || !res.body) throw await this.refused(res);
    const tmp = join(this.dir, 'tmp', randomUUID());
    const hash = createHash('sha256');
    try {
      await pipeline(Readable.fromWeb(res.body as never), async function* (src) { for await (const c of src) { hash.update(c as Buffer); yield c; } }, createWriteStream(tmp), { signal: this.stop.signal });
      if (sha && hash.digest('hex') !== sha) throw new Error('Stažený soubor je poškozený.');
      renameSync(tmp, this.blob(name));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  private downloadOne(f: Row): Promise<void> { return this.save(`/files/${f.id}/content`, f.sha256, f.sha256); }

  private downloading: Promise<void> | undefined;
  /** Fetches missing files one by one in the background and removes those nobody needs. */
  download(): Promise<void> {
    this.downloading ??= (async () => {
      const files = [...this.store.items('file')];
      const wanted = new Set(files.flatMap((f) => [f.sha256, `${f.sha256}.nahled`]));
      for (const name of readdirSync(join(this.dir, 'files'))) if (!wanted.has(name)) rmSync(this.blob(name), { force: true });
      const limit = this.fileLimit;
      for (const f of files.sort((a, b) => a.size_bytes - b.size_bytes)) {
        if (this.stopped || this.state !== 'online') return;
        if (f.state === 'trashed' || this.store.pending(f.id)) continue;
        try {
          if (f.has_thumbnail && !existsSync(this.blob(`${f.sha256}.nahled`))) await this.save(`/files/${f.id}/thumbnail`, `${f.sha256}.nahled`);
          if ((limit === null || f.size_bytes <= limit) && !existsSync(this.blob(f.sha256))) await this.downloadOne(f);
        } catch (err) {
          if (this.stopped || err instanceof Offline || err instanceof SignedOut) return;
          console.error('Stažení souboru:', (err as Error).message);
        }
      }
    })().finally(() => { this.downloading = undefined; });
    return this.downloading;
  }
  filesSize(): number { return readdirSync(join(this.dir, 'files')).reduce((sum, n) => sum + statSync(this.blob(n)).size, 0); }

  // Files added without a connection follow the same part-by-part protocol as on the server.
  private uploadHere(path: string): boolean {
    const id = /^\/uploads\/([\w-]+)$/.exec(path)?.[1];
    return !!id && !!this.store.one('select 1 as x from uploads where id = ?', id);
  }
  private upload(method: string, path: string, query: URLSearchParams, data: Row, body?: Uint8Array) {
    if (!path.startsWith('/uploads')) return undefined;
    if (path === '/uploads' && method === 'POST') {
      if (data.replace_file_id) return undefined;
      const id = randomUUID();
      const tmp = join(this.dir, 'tmp', id);
      writeFileSync(tmp, '');
      this.store.run('insert into uploads (id, data, path) values (?, ?, ?)', id, JSON.stringify(data), tmp);
      return { status: 201, body: { id, size_bytes: data.size_bytes, received_bytes: 0 } };
    }
    const row = this.store.one('select * from uploads where id = ?', path.split('/')[2] ?? '');
    if (!row) return undefined;
    const meta = JSON.parse(row.data) as Row;
    const received = existsSync(row.path) ? statSync(row.path).size : 0;
    if (method === 'GET') return { status: 200, body: { id: row.id, size_bytes: meta.size_bytes, received_bytes: received } };
    if (method !== 'PUT') return undefined;
    if (Number(query.get('offset')) !== received) throw new LocalError(409, 'offset_mismatch', 'Část nenavazuje na přijatá data.');
    appendFileSync(row.path, body ?? new Uint8Array());
    const size = received + (body?.length ?? 0);
    if (size > meta.size_bytes) throw new LocalError(422, 'validation_failed', 'Dat je víc, než bylo ohlášeno.');
    if (size < meta.size_bytes) return { status: 200, body: { id: row.id, size_bytes: meta.size_bytes, received_bytes: size } };
    // Files are at most a few hundred MB here; hashing them at once keeps the queue simple.
    const sha = createHash('sha256').update(readFileSync(row.path)).digest('hex');
    const { size_bytes, filename, mime_type = 'application/octet-stream', ...place } = meta;
    renameSync(row.path, this.blob(sha));
    const item = this.store.transaction(() => {
      const o = this.local.draft('file', { title: filename, ...place }, {
        filename, mime_type, size_bytes, sha256: sha, version: 1, page_count: null, note_ids: place.parent_id ? [place.parent_id] : [], processing: 'queued', processing_error: null, derived_text_kind: null, has_thumbnail: false,
      });
      this.store.addOp({ op_id: randomUUID(), object_id: o.id, kind: 'file', type: 'file', base: null, payload: { ...place, id: o.id, filename, mime_type, size_bytes, _sha: sha }, title: filename, local_revision: o.revision });
      this.store.run('delete from uploads where id = ?', row.id);
      return o;
    });
    return { status: 200, body: { id: row.id, size_bytes, received_bytes: size, file: { ...item, text: null } } };
  }
  private async pushFile(op: Op): Promise<void> {
    const { _sha, ...meta } = op.payload;
    try {
      const path = this.blob(_sha);
      if (!existsSync(path)) return this.fail(op, 'Soubor už v počítači není.');
      const file = await open(path);
      try {
        let up = await this.post('/uploads', meta);
        while (!up.file) {
          const part = Buffer.alloc(Math.min(PART, meta.size_bytes - up.received_bytes));
          await file.read(part, 0, part.length, up.received_bytes);
          const res = await this.call(`/uploads/${up.id}?offset=${up.received_bytes}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: part, timeout: 180_000 });
          if (!res.ok) throw await this.refused(res);
          up = (await res.json()) as Row;
        }
        const saved = up.file as Row;
        this.store.transaction(() => {
          this.store.removeOp(op.seq);
          this.settled(op, saved.revision);
          if (this.store.pending(op.object_id)) this.store.setBase(op.object_id, saved.revision);
          else this.store.accept(saved, true);
        });
      } finally {
        await file.close();
      }
    } catch (err) {
      const { status, code, message } = err as { status?: number; code?: string; message: string };
      if (status === undefined) throw err;
      // An earlier attempt got through and only its answer was lost.
      if (code === 'already_exists') { this.store.removeOp(op.seq); await this.refetch(op.object_id); } else this.fail(op, message);
    }
    this.report();
  }

  // ------------------------------------------------------------- refused changes, settled by the user
  problems(): { seq: number; title: string; type: string; kind: string; error: string; can_copy: boolean }[] {
    return this.store.failed().map((op) => ({ seq: op.seq, title: op.title, type: op.type, kind: op.kind, error: op.error!, can_copy: op.type === 'note' && op.kind !== 'state' && !!this.store.item(op.object_id) }));
  }
  async resolve(seq: number, how: 'retry' | 'copy' | 'discard'): Promise<void> {
    const op = this.store.failed().find((o) => o.seq === seq);
    if (!op) return;
    if (how === 'retry') this.store.run('update ops set error = null where seq = ?', seq);
    else {
      this.store.transaction(() => {
        const mine = this.store.full(op.object_id);
        for (const o of this.store.opsOf(op.object_id)) this.store.removeOp(o.seq);
        if (how === 'copy' && mine) this.local.create('note', { title: `${mine.title || 'Bez názvu'} (neodeslaná verze)`, content_json: mine.content_json });
        // Without a connection the refused version must not pretend to be saved.
        if (op.kind === 'create' || op.kind === 'file') this.store.drop(op.object_id);
      });
      if (this.state === 'online') await this.refetch(op.object_id).catch(() => {});
      else this.store.set('cursor', undefined);
    }
    this.report();
    this.changed();
    if (this.state === 'online') await this.sync();
  }
}

/** Removes everything ORCA NOTE stored on this computer. */
export function wipe(dir: string): void {
  for (const name of ['orca-note.db', 'orca-note.db-wal', 'orca-note.db-shm', 'files', 'tmp', 'ui']) rmSync(join(dir, name), { recursive: true, force: true });
}
