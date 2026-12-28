import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { start, type Ctx } from '../../test/helpers.ts';
import { Engine, Offline, wipe, type Account, type Hooks } from '../src/engine.ts';
import type { Row } from '../src/store.ts';

let ctx: Ctx;
let server: string;
const text = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

beforeAll(async () => {
  ctx = await start();
  server = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => { ctx?.app.server.closeAllConnections(); await ctx?.close(); });

class Computer {
  connected = true;
  /** The request reaches the server, only the answer gets lost. */
  loseAnswer = false;
  conflicts: string[] = [];
  gone: string | undefined;
  engine!: Engine;
  readonly dir = mkdtempSync(join(tmpdir(), 'orca-pc-'));
  account!: Account;
  async pair(name: string) {
    const session = await ctx.m.db.db.one(ctx.m.db.sql`insert into devices (user_id, name, platform) values (${ctx.admin.id}, ${name}, 'macos') returning id`);
    const token = `onu_${randomBytes(24).toString('hex')}`;
    await ctx.m.db.db.run(ctx.m.db.sql`insert into sessions (user_id, kind, device_id, name, token_hash) values (${ctx.admin.id}, 'device', ${session!.id}, ${name}, ${ctx.m.crypto.hashToken(token)})`);
    this.account = { server, token, device_id: session!.id, device_name: name, email: ctx.admin.email };
    return this.open();
  }
  open(hooks: Hooks = {}) {
    this.engine = new Engine({
      dir: this.dir, account: this.account, retry: 50,
      fetch: async (url, init) => {
        if (!this.connected) throw new TypeError('fetch failed');
        const res = await fetch(url, { ...init, ...(init?.body ? { duplex: 'half' } : {}) } as RequestInit);
        if (this.loseAnswer && init?.method && init.method !== 'GET') { this.loseAnswer = false; this.connected = false; await res.body?.cancel(); throw new TypeError('fetch failed'); }
        return res;
      },
      hooks: { conflict: (t) => this.conflicts.push(t), signedOut: (r) => { this.gone = r; }, ...hooks },
    });
    this.engine.start();
    return this;
  }
  async call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await this.engine.handle(method, url, body === undefined ? {} : { 'content-type': 'application/json' }, body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)));
    return { status: res.status, body: await res.json() };
  }
  async online() {
    this.connected = true;
    this.engine.kick();
    await vi.waitFor(() => { expect(this.engine.status()).toMatchObject({ state: 'online', waiting: 0, progress: null }); expect(this.engine.store.get('cursor')).toBeTruthy(); }, { timeout: 8000, interval: 20 });
    await this.engine.sync();
  }
  /** The next request finds out that the connection is gone. */
  async offline() {
    this.connected = false;
    await this.engine.handle('GET', '/tags').catch(() => {});
    expect(this.engine.status().state).toBe('offline');
  }
}
const all: Computer[] = [];
const computer = async (name = 'Počítač') => {
  const c = new Computer();
  all.push(c);
  await c.pair(name);
  await c.online();
  return c;
};
afterEach(async () => { for (const c of all.splice(0)) { await c.engine.close(); rmSync(c.dir, { recursive: true, force: true }); } });
const web = (method: string, url: string, body?: unknown) => ctx.admin.call(method, url, body);
const newNote = async (title: string, body = 'původní text') => (await web('POST', '/notes', { title, content_json: text(body) })).body as Row;

test('po stažení čte, hledá a filtruje i bez připojení', async () => {
  const tag = (await web('POST', '/tags', { title: 'Práce', workspace_id: ctx.admin.ws })).body;
  const sub = (await web('POST', '/tags', { title: 'Klienti', workspace_id: ctx.admin.ws, parent_id: tag.id })).body;
  const note = (await web('POST', '/notes', { title: 'Smlouva s dodavatelem', content_json: text('Podepsat smlouvu o dílo do pátku'), tag_ids: [sub.id] })).body;
  const c = await computer();
  const online = (await c.call('GET', `/notes?workspace_id=${ctx.admin.ws}&tag_id=${tag.id}`)).body;
  await c.offline();
  const list = (await c.call('GET', `/notes?workspace_id=${ctx.admin.ws}&tag_id=${tag.id}`)).body;
  expect(list.items).toEqual(online.items);
  expect((await c.call('GET', `/notes/${note.id}`)).body).toEqual((await web('GET', `/notes/${note.id}`)).body);
  for (const q of ['smlouvy', 'DODAVATEL', 'podepsat tag:Klienti', '"smlouvu"']) expect((await c.call('GET', `/search?q=${encodeURIComponent(q)}`)).body.items.map((h: Row) => h.object.id), q).toContain(note.id);
  expect((await c.call('GET', '/search?q=neexistuje')).body.items).toEqual([]);
  expect((await c.call('GET', '/search/suggest?q=smlo')).body.items[0].id).toBe(note.id);
  expect((await c.call('GET', '/me')).body.id).toBe(ctx.admin.id);
  await expect(c.call('GET', '/admin/users')).rejects.toBeInstanceOf(Offline);
});

test('změny bez připojení se odešlou a obrazovka pak ukládá dál', async () => {
  const note = await newNote('Nákup');
  const c = await computer();
  await c.offline();
  const nb = (await c.call('POST', '/notebooks', { workspace_id: ctx.admin.ws, title: 'Domácnost' })).body;
  const made = (await c.call('POST', '/notes', { workspace_id: ctx.admin.ws, notebook_id: nb.id, title: 'Nová', content_json: text('jedna') })).body;
  let screen = (await c.call('PATCH', `/notes/${made.id}`, { base_revision: made.revision, content_json: text('jedna dvě') })).body;
  expect(c.engine.store.opsOf(made.id)).toHaveLength(1);
  const moved = (await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, notebook_id: nb.id })).body;
  expect(moved.notebook_id).toBe(nb.id);
  const edited = (await c.call('PATCH', `/notes/${note.id}`, { base_revision: moved.revision, title: 'Nákup 2', content_json: text('mléko') })).body;
  expect(edited.revision).toBeGreaterThan(note.revision);
  expect((await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: text('stará') })).status).toBe(409);
  const task = (await c.call('POST', '/tasks', { title: 'Zaplatit', due_at: '2026-01-01T08:00:00Z', repeat_rule: 'FREQ=DAILY' })).body;
  const done = (await c.call('PATCH', `/tasks/${task.id}`, { base_revision: task.revision, done: true })).body;
  expect(done.done).toBe(false);
  await c.online();
  expect((await web('GET', `/notes/${made.id}`)).body).toMatchObject({ plaintext: 'jedna dvě', notebook_id: nb.id });
  expect((await web('GET', `/notes/${note.id}`)).body).toMatchObject({ title: 'Nákup 2', plaintext: 'mléko', notebook_id: nb.id });
  expect(Date.parse((await web('GET', `/tasks/${task.id}`)).body.due_at)).toBe(Date.parse(done.due_at));
  // The screen still remembers the revision it got without a connection.
  screen = (await c.call('PATCH', `/notes/${made.id}`, { base_revision: screen.revision, content_json: text('jedna dvě tři') })).body;
  expect(screen.plaintext).toBe('jedna dvě tři');
  expect(Number.isInteger(screen.revision)).toBe(true);
  expect(c.conflicts).toEqual([]);
});

test('souběžná úprava jinde vytvoří druhou verzi a nic se neztratí', async () => {
  const note = await newNote('Zápis');
  const tag = (await web('POST', '/tags', { title: 'Souběh', workspace_id: ctx.admin.ws })).body;
  const only = await newNote('Jen štítek');
  const c = await computer('Notebook');
  await c.offline();
  const mine = (await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: text('moje verze') })).body;
  await c.call('PATCH', `/notes/${only.id}`, { base_revision: only.revision, content_json: text('nový text') });
  await web('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: text('cizí verze') });
  await web('PATCH', `/notes/${only.id}`, { tag_ids: [tag.id] });
  await c.online();
  expect(c.conflicts).toEqual(['Zápis']);
  expect((await web('GET', `/notes/${note.id}`)).body.plaintext).toBe('cizí verze');
  expect((await c.call('GET', `/notes/${note.id}`)).body.plaintext).toBe('cizí verze');
  const copies = (await web('GET', '/search?q=intitle:konflikt')).body.items;
  expect(copies).toHaveLength(1);
  expect((await web('GET', `/notes/${copies[0].object.id}`)).body.plaintext).toBe('moje verze');
  // A new tag alone is not a conflict.
  expect((await web('GET', `/notes/${only.id}`)).body).toMatchObject({ plaintext: 'nový text', tag_ids: [tag.id] });
  // The open screen must not overwrite the other version with its old text.
  expect((await c.call('PATCH', `/notes/${note.id}`, { base_revision: mine.revision, content_json: text('přepis') })).status).toBe(409);
});

test('ztracená odpověď serveru nic nezdvojí', async () => {
  const note = await newNote('Výpadek');
  const c = await computer();
  c.loseAnswer = true;
  const first = await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: text('uloženo') });
  expect(first.status).toBe(200);
  await c.call('PATCH', `/notes/${note.id}`, { base_revision: first.body.revision, content_json: text('uloženo a dál') });
  await c.online();
  c.loseAnswer = true;
  const made = (await c.call('POST', '/notes', { workspace_id: ctx.admin.ws, title: 'Jen jednou' })).body;
  await c.online();
  // The queue itself is cut off in the middle.
  await c.offline();
  await c.call('POST', '/tasks', { title: 'Úkol z fronty' });
  c.connected = true;
  c.loseAnswer = true;
  c.engine.kick();
  await vi.waitFor(() => expect(c.connected).toBe(false));
  await c.online();
  expect((await web('GET', `/notes/${note.id}`)).body.plaintext).toBe('uloženo a dál');
  expect(c.conflicts).toEqual([]);
  expect((await web('GET', '/search?q=intitle:jednou')).body.items.map((h: Row) => h.object.id)).toEqual([made.id]);
  expect((await web('GET', '/tasks?limit=200')).body.items.filter((t: Row) => t.title === 'Úkol z fronty')).toHaveLength(1);
});

test('soubory: stažení, čtení po částech a přidání bez připojení', async () => {
  const bytes = randomBytes(6 * 1024 * 1024);
  const note = await newNote('Přílohy');
  const up = (await web('POST', '/uploads', { filename: 'plán.bin', size_bytes: bytes.length, parent_id: note.id })).body;
  const put = await fetch(`${server}/api/v1/uploads/${up.id}?offset=0`, { method: 'PUT', headers: { cookie: ctx.admin.cookie, origin: 'http://localhost:8080', 'content-type': 'application/octet-stream' }, body: bytes });
  const file = ((await put.json()) as Row).file;
  const c = await computer();
  await vi.waitFor(() => expect(existsSync(c.engine.blob(file.sha256))).toBe(true), { timeout: 8000 });
  await c.offline();
  const part = await c.engine.handle('GET', `/files/${file.id}/content`, { range: 'bytes=10-19' });
  expect(part.status).toBe(206);
  expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(10, 20));

  const mine = randomBytes(5 * 1024 * 1024 + 7);
  const local = (await c.call('POST', '/uploads', { filename: 'foto.png', mime_type: 'image/png', size_bytes: mine.length, parent_id: note.id })).body;
  const send = async (offset: number, end: number) => (await c.engine.handle('PUT', `/uploads/${local.id}?offset=${offset}`, { 'content-type': 'application/octet-stream' }, mine.subarray(offset, end))).json() as Promise<Row>;
  expect((await send(0, 5 * 1024 * 1024)).received_bytes).toBe(5 * 1024 * 1024);
  const added = (await send(5 * 1024 * 1024, mine.length)).file;
  await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: { type: 'doc', content: [{ type: 'image', attrs: { file_id: added.id } }] } });
  expect((await c.call('GET', `/notes/${note.id}`)).body.file_ids).toContain(added.id);
  await c.online();
  const onServer = (await web('GET', `/files/${added.id}`)).body;
  expect(onServer).toMatchObject({ filename: 'foto.png', size_bytes: mine.length, sha256: createHash('sha256').update(mine).digest('hex'), parent_id: note.id });
  expect(JSON.stringify((await web('GET', `/notes/${note.id}`)).body.content_json)).toContain(added.id);
});

test('koš, zápisník a hromadné akce odpovídají serveru', async () => {
  const nb = (await web('POST', '/notebooks', { workspace_id: ctx.admin.ws, title: 'Archiv 2020' })).body;
  const [a, b] = [(await web('POST', '/notes', { notebook_id: nb.id, title: 'A' })).body, (await web('POST', '/notes', { notebook_id: nb.id, title: 'B' })).body];
  const c = await computer();
  await c.offline();
  await c.call('POST', `/objects/${a.id}/trash`);
  await c.call('POST', `/objects/${nb.id}/trash`);
  const trash = (await c.call('GET', '/trash')).body.items.map((o: Row) => o.id);
  expect(trash).toEqual(expect.arrayContaining([a.id, nb.id]));
  expect(trash).not.toContain(b.id);
  await c.call('POST', '/objects/bulk', { ids: [nb.id], action: 'restore' });
  expect((await c.call('GET', `/notes/${b.id}`)).body.state).toBe('active');
  await c.call('POST', '/objects/bulk', { ids: [a.id], action: 'delete' });
  await c.online();
  expect((await web('GET', `/notes/${b.id}`)).body.state).toBe('active');
  expect((await web('GET', `/notes/${a.id}`)).status).toBe(404);
});

test('odmítnutou změnu rozhodne uživatel', async () => {
  const note = await newNote('Smazaná jinde');
  const c = await computer();
  await c.offline();
  await c.call('PATCH', `/notes/${note.id}`, { base_revision: note.revision, content_json: text('nesmí se ztratit') });
  await web('POST', '/objects/bulk', { ids: [note.id], action: 'delete' });
  await c.online();
  expect(c.engine.problems()).toMatchObject([{ title: 'Smazaná jinde', can_copy: true }]);
  await c.engine.resolve(c.engine.problems()[0]!.seq, 'copy');
  await c.online();
  expect(c.engine.problems()).toEqual([]);
  expect(c.engine.store.item(note.id)).toBeUndefined();
  const [hit] = (await web('GET', '/search?q=intitle:neodeslaná')).body.items;
  expect((await web('GET', `/notes/${hit.object.id}`)).body.plaintext).toBe('nesmí se ztratit');
});

test('změny odjinud dorazí samy, čekající změny přežijí restart, odpojení se pozná', async () => {
  const c = await computer();
  const note = await newNote('Živě');
  await vi.waitFor(() => expect(c.engine.store.item(note.id)).toBeTruthy(), { timeout: 5000 });
  await web('POST', '/objects/bulk', { ids: [note.id], action: 'delete' });
  await vi.waitFor(() => expect(c.engine.store.item(note.id)).toBeUndefined(), { timeout: 5000 });
  await c.offline();
  const made = (await c.call('POST', '/notes', { workspace_id: ctx.admin.ws, title: 'Před restartem' })).body;
  await c.engine.close();
  c.open();
  expect((await c.call('GET', `/notes/${made.id}`)).body.title).toBe('Před restartem');
  await c.online();
  expect((await web('GET', `/notes/${made.id}`)).status).toBe(200);
  await web('DELETE', `/me/devices/${c.account.device_id}`);
  await newNote('Budíček');
  await vi.waitFor(() => expect(c.gone).toBe('revoked'), { timeout: 5000 });
  await c.engine.close();
  wipe(c.dir);
  expect(existsSync(join(c.dir, 'orca-note.db'))).toBe(false);
  c.account = { ...c.account, token: 'onu_nic' };
  c.open();
  await vi.waitFor(() => expect(c.gone).toBe('expired'), { timeout: 5000 });
});

test('po obnově serveru ze zálohy se načte nový snímek a čekající změny zůstanou', async () => {
  const c = await computer();
  await c.offline();
  const made = (await c.call('POST', '/notes', { workspace_id: ctx.admin.ws, title: 'Po obnově' })).body;
  await ctx.m.db.db.run(ctx.m.db.sql`update instance set epoch = epoch + 1`);
  await c.online();
  expect((await web('GET', `/notes/${made.id}`)).body.title).toBe('Po obnově');
  expect(c.engine.store.item(made.id)).toMatchObject({ title: 'Po obnově', revision: 1 });
});
