import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { addUser, caller, doc, start, uploadFile, type Call, type Ctx, type User } from './helpers.ts';

// Numbers in the names refer to the acceptance scenarios in docs/testing/ORCA-MEMORY-ACCEPTANCE-TESTS.md.
let ctx: Ctx;
let u: User;
let other: User;
beforeAll(async () => { ctx = await start(); u = ctx.admin; other = await addUser(ctx, 'jana@example.com'); });
afterAll(() => ctx.close());

const I = '/integrations';
let client: { id: string; secret: string };
let api: Call;
const token = async (c = client) => (await caller(ctx.app)('POST', `${I}/token`, `grant_type=client_credentials&client_id=${c.id}&client_secret=${c.secret}`, { 'content-type': 'application/x-www-form-urlencoded' }));
const bearer = async (c = client) => caller(ctx.app, '', { authorization: `Bearer ${(await token(c)).body.access_token}` });
const register = async (ai: string[]) => {
  const r = (await u.call('POST', '/integration/clients', { name: 'Znalosti', enforceable_ai_policies: ai })).body;
  return { id: r.client.id, secret: r.client_secret };
};
const note = async (title: string, extra = {}, who = u) => (await who.call('POST', '/notes', { title, content_json: doc(`obsah ${title}`), ...extra })).body;
const snapshot = async (a = api) => {
  const items = []; let page = ''; let cursor;
  do { const r = (await a('GET', `${I}/snapshot?limit=2${page && `&page=${page}`}`)).body; items.push(...r.items); page = r.next_page; cursor = r.cursor; } while (page);
  return { items, cursor };
};
const changes = async (cursor: string, a = api) => (await a('GET', `${I}/changes?cursor=${cursor}`)).body;
let nb: string;

it('01, 02 bez integrace vše funguje a integrace je vypnutá', async () => {
  expect((await u.call('GET', '/integration/settings')).body.enabled).toBe(false);
  const n = await note('Bez integrace');
  expect(n.memory_state).toBe('integration_off');
  client = await register(['local_only']);
  api = await bearer();
  expect((await api('GET', `${I}/info`)).body.error.code).toBe('integration_disabled');
  expect((await caller(ctx.app)('GET', `${I}/notes`)).status).toBe(401);
  expect((await u.call('GET', `${I}/notes`)).status).toBe(401); // a person's session is no integration key
});

it('03–06 klient dostane jen povolené, soukromé a cizí se tváří, že neexistuje', async () => {
  await u.call('PUT', '/integration/settings', { enabled: true });
  expect((await snapshot()).items).toEqual([]);
  nb = (await u.call('POST', '/notebooks', { title: 'Technika', knowledge_policy: 'automatic' })).body.id;
  expect((await u.call('GET', `/notebooks/${nb}`)).body.effective_knowledge_policy).toBe('private'); // the workspace still says private
  const a = await note('Povolená', { notebook_id: nb });
  await u.call('PUT', `/integration/clients/${client.id}/grants/${u.ws}`, { notebook_ids: [nb] });
  expect((await snapshot()).items).toEqual([]);
  await u.call('PATCH', `/workspaces/${u.ws}`, { knowledge_policy: 'automatic' });
  const secret = await note('Soukromá', { notebook_id: nb, knowledge_policy: 'private' });
  const outside = await note('Mimo zápisník', { knowledge_policy: 'automatic' });
  const foreign = await note('Cizí', { knowledge_policy: 'automatic' }, other);
  const s = await snapshot();
  expect(s.items.map((i) => i.title).sort()).toEqual(['Osobní', 'Povolená', 'Technika']);
  const got = (await api('GET', `${I}/notes/${a.id}`)).body;
  expect(got).toMatchObject({ source_system: 'orca_note', object_type: 'note', notebook_id: nb, content_markdown: 'obsah Povolená', knowledge_policy: 'automatic', ai_processing_policy: 'local_only', representation: 'full', deleted: false, revision: 1 });
  expect(got.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  for (const n of [secret, outside, foreign]) for (const p of ['', '/content', '/versions']) expect((await api('GET', `${I}/notes/${n.id}${p}`)).status).toBe(404);
  expect((await other.call('PUT', `/integration/clients/${client.id}/grants/${u.ws}`, {})).status).toBe(404);
  expect((await u.call('PUT', `/integration/clients/${client.id}/grants/${other.ws}`, {})).status).toBe(404); // not even the server admin
  expect((await u.call('GET', `/notes/${a.id}`)).body.memory_state).toBe('fetched');
  expect((await u.call('GET', `/notes/${secret.id}`)).body.memory_state).toBe('private');
});

it('07–11, 14 změny jsou v žurnálu, opakovatelné, s revizí a tombstonem', async () => {
  const { cursor } = await snapshot();
  const n = await note('Nová', { notebook_id: nb });
  let c = await changes(cursor);
  expect(c.changes).toMatchObject([{ event_type: 'note.created', action: 'upsert', object_id: n.id, revision: 1 }]);
  expect(await changes(cursor)).toEqual(c);
  await api('GET', `${I}/notes/${n.id}`);
  await u.call('PATCH', `/notes/${n.id}`, { base_revision: 1, content_json: doc('jiný text') });
  expect((await u.call('GET', `/notes/${n.id}`)).body.memory_state).toBe('update_pending');
  c = await changes(c.next_cursor);
  expect(c.changes).toMatchObject([{ event_type: 'note.updated', object_id: n.id, revision: 2, changed: ['content'] }]);
  await u.call('PATCH', `/notes/${n.id}`, { title: 'Přejmenovaná' });
  c = await changes(c.next_cursor);
  expect(c.changes[0]).toMatchObject({ revision: 3, changed: ['content', 'metadata'] }); // the title is part of the content
  const tag = (await u.call('POST', '/tags', { title: 'dab' })).body;
  c = await changes(c.next_cursor);
  await u.call('PATCH', `/notes/${n.id}`, { tag_ids: [tag.id] });
  c = await changes(c.next_cursor);
  expect(c.changes[0]).toMatchObject({ revision: 4, changed: ['metadata'] });
  const now = (await api('GET', `${I}/notes/${n.id}`)).body;
  expect(now).toMatchObject({ object_id: n.id, content_revision: 3, revision: 4, tags: ['dab'] });
  await u.call('DELETE', `/notes/${n.id}`);
  c = await changes(c.next_cursor);
  expect(c.changes[0]).toMatchObject({ action: 'remove', reason: 'trashed', object_id: n.id });
  await u.call('DELETE', `/notes/${n.id}?permanent=true`);
  c = await changes(c.next_cursor);
  expect(c.changes[0]).toMatchObject({ event_type: 'note.deleted', action: 'remove', reason: 'deleted' });
  expect(JSON.stringify(c.changes)).not.toContain('Přejmenovaná');
  expect((await api('GET', `${I}/notes/${n.id}`)).status).toBe(404);
  // a private note the client never saw leaves no trace
  await note('Nikdy neviděná', { notebook_id: nb, knowledge_policy: 'private' });
  expect((await changes(c.next_cursor)).changes).toEqual([]);
});

it('12 odebrání přístupu se ohlásí a schválení platí jen pro danou verzi', async () => {
  const n = await note('Ke schválení', { notebook_id: nb, knowledge_policy: 'manual_approval' });
  let { cursor } = await snapshot();
  expect((await api('GET', `${I}/notes/${n.id}`)).status).toBe(404);
  const waiting = (await u.call('GET', '/integration/approvals')).body.items;
  expect(waiting.map((x: any) => x.id)).toContain(n.id);
  const approve = async (rev: number) => (await u.call('POST', '/integration/approvals', { items: [{ object_id: n.id, content_revision: rev }], decision: 'approved' })).body;
  expect(await approve(9)).toMatchObject({ decided: 0, outdated: [n.id] });
  expect(await approve(1)).toMatchObject({ decided: 1 });
  expect((await api('GET', `${I}/notes/${n.id}`)).status).toBe(200);
  cursor = (await snapshot()).cursor;
  await u.call('PATCH', `/notes/${n.id}`, { base_revision: 1, content_json: doc('nový neschválený text') });
  expect((await changes(cursor)).changes.at(-1)).toMatchObject({ action: 'stale', reason: 'awaiting_approval' });
  expect((await api('GET', `${I}/notes/${n.id}`)).status).toBe(404);
  await u.call('PATCH', `/notes/${n.id}`, { knowledge_policy: 'private' });
  expect((await changes(cursor)).changes.at(-1)).toMatchObject({ event_type: 'access.revoked', action: 'remove', reason: 'access_revoked' });
  await snapshot();
  cursor = (await snapshot()).cursor;
  await u.call('PATCH', `/notebooks/${nb}`, { knowledge_policy: 'metadata_only' });
  const m = await snapshot();
  const meta = m.items.find((i) => i.object_type === 'note');
  expect(meta).toMatchObject({ representation: 'metadata_only', content_hash: null });
  expect((await api('GET', `${I}/notes/${meta.object_id}`)).body.content_markdown).toBeUndefined();
  expect((await api('GET', `${I}/notes/${meta.object_id}/content`)).body.error.code).toBe('metadata_only');
  await u.call('PATCH', `/notebooks/${nb}`, { knowledge_policy: 'automatic' });
});

it('16, 17 originál souboru chce zvláštní souhlas a text má uvedený původ', async () => {
  const f = (await uploadFile(u, 'manuál.txt', 'text manuálu', `?notebook_id=${nb}`)).body;
  while (await ctx.m.worker.runOne()) { /* next */ }
  await ctx.m.db.db.run(ctx.m.db.sql`update files set text_source = 'ocr' where object_id = ${f.id}`);
  expect((await api('GET', `${I}/documents/${f.id}/text`)).body).toMatchObject({ text: 'text manuálu', origin: 'ocr', machine_generated: true });
  expect((await api('GET', `${I}/documents/${f.id}/download`)).body.error.code).toBe('insufficient_scope');
  const scopes = (await u.call('GET', '/integration/clients')).body.items.find((c: any) => c.id === client.id).scopes;
  await u.call('PATCH', `/integration/clients/${client.id}`, { scopes: [...scopes, 'documents:download'] });
  const a = await bearer();
  expect((await a('GET', `${I}/documents/${f.id}/download`)).status).toBe(403);
  await u.call('PUT', `/integration/clients/${client.id}/grants/${u.ws}`, { notebook_ids: [nb], allow_original_files: true });
  expect((await a('GET', `${I}/documents/${f.id}/download`)).raw.toString()).toBe('text manuálu');
});

it('18 obsah local_only nedostane klient, který to neumí vynutit', async () => {
  const weak = await register([]);
  await u.call('PUT', `/integration/clients/${weak.id}/grants/${u.ws}`, { notebook_ids: null });
  const a = await bearer(weak);
  expect((await snapshot(a)).items).toEqual([]);
  // the strictest policy on the path wins, so every level has to allow it
  await u.call('PATCH', `/workspaces/${u.ws}`, { ai_processing_policy: 'external_allowed' });
  await u.call('PATCH', `/notebooks/${nb}`, { ai_processing_policy: 'external_allowed' });
  const open = await note('Veřejně použitelná', { notebook_id: nb, ai_processing_policy: 'external_allowed' });
  const local = await note('Jen místně', { notebook_id: nb, ai_processing_policy: 'local_only' });
  const ids = (await snapshot(a)).items.map((i) => i.object_id);
  expect(ids).toContain(open.id);
  expect(ids).not.toContain(local.id);
  expect((await snapshot()).items.map((i) => i.object_id)).toContain(local.id);
  await u.call('DELETE', `/integration/clients/${weak.id}`);
  expect((await a('GET', `${I}/info`)).status).toBe(401);
});

it('10, 13, 15 webhook je podepsaný, výpadek nic nezdrží a změna zůstane v žurnálu', async () => {
  const seen: { headers: any; body: string }[] = [];
  let status = 500;
  const srv: Server = createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => { seen.push({ headers: req.headers, body: b }); res.statusCode = status; res.end(); }); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  for (const bad of ['http://example.com/x', 'http://10.0.0.1/', 'https://u:p@example.com/']) expect((await u.call('POST', `/integration/clients/${client.id}/webhooks`, { url: bad })).status, bad).toBe(422);
  const hook = (await u.call('POST', `/integration/clients/${client.id}/webhooks`, { url: `http://127.0.0.1:${port}/hook` })).body;
  const { dispatchWebhooks, deliverWebhooks } = await import('../src/integration/webhooks.ts');
  const { cursor } = await snapshot();
  const n = await note('Webhooková', { notebook_id: nb });
  await dispatchWebhooks();
  await deliverWebhooks();
  await deliverWebhooks(); // waits for its retry time
  expect(seen.length).toBe(1);
  expect((await changes(cursor)).changes[0].object_id).toBe(n.id);
  status = 204;
  await ctx.m.db.db.run(ctx.m.db.sql`update webhook_deliveries set next_attempt_at = now() - interval '1 s'`);
  await deliverWebhooks();
  const { headers, body } = seen[1]!;
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(headers['x-orca-signature'])!;
  expect(createHmac('sha256', hook.secret).update(`${t}.${body}`).digest('hex')).toBe(v1);
  expect(body).not.toContain('Webhooková');
  expect((await u.call('GET', `/integration/webhooks/${hook.id}/deliveries`)).body.items[0]).toMatchObject({ status: 'delivered', attempts: 2 });
  srv.close();
});

it('webhook s veřejným jménem nesmí mířit do vnitřní sítě', async () => {
  const { deliverWebhooks } = await import('../src/integration/webhooks.ts');
  const { encrypt } = ctx.m.crypto;
  const { db, sql } = ctx.m.db;
  const w = (await db.one(sql`insert into webhooks (client_id, url, secret_enc, event_types, dispatched_sequence) values (${client.id}, 'https://localhost:1/', ${encrypt('x')}, ${[] as string[]}, 0) returning id`))!;
  await db.run(sql`insert into webhook_deliveries (webhook_id, sequence, payload) values (${w.id}, 1, '{"event_type":"x"}')`);
  await deliverWebhooks();
  expect((await db.one(sql`select error from webhook_deliveries where webhook_id = ${w.id}`))!.error).toMatch(/privátní/);
});

it('19 po obnově ze zálohy starý ukazatel neplatí, identita zůstane', async () => {
  const { cursor, items } = await snapshot();
  const before = (await api('GET', `${I}/info`)).body;
  await ctx.m.db.db.run(ctx.m.db.sql`update instance set epoch = epoch + 1`);
  const r = await api('GET', `${I}/changes?cursor=${cursor}`);
  expect([r.status, r.body.error.code]).toEqual([410, 'cursor_expired']);
  expect((await api('GET', `${I}/info`)).body.instance_id).toBe(before.instance_id);
  expect((await snapshot()).items.map((i) => i.object_id)).toEqual(items.map((i) => i.object_id));
});

it('20, 22 odpojení klienta nic nesmaže a stav je pravdivý', async () => {
  const count = (await u.call('GET', '/notes?limit=100')).body.items.length;
  const hist = (await u.call('GET', `/integration/clients/${client.id}/deliveries`)).body.items;
  expect(hist.length).toBeGreaterThan(3);
  await u.call('DELETE', `/integration/clients/${client.id}`);
  expect((await token()).status).toBeGreaterThanOrEqual(401);
  expect((await api('GET', `${I}/info`)).status).toBe(401);
  expect((await u.call('GET', '/notes?limit=100')).body.items.length).toBe(count);
  expect((await u.call('GET', `/notes?limit=100`)).body.items.map((i: any) => i.memory_state)).not.toContain('indexed');
});
