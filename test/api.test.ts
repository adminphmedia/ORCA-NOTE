import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUser, caller, doc, start, uploadFile, type Ctx, type User } from './helpers.ts';

let ctx: Ctx;
let jana: User;
let host: User;
beforeAll(async () => { ctx = await start(); jana = await addUser(ctx, 'jana@example.com'); host = await addUser(ctx, 'host@example.com', 'guest'); });
afterAll(() => ctx.close());

const note = async (u: User, title: string, text = 'obsah', extra = {}) => (await u.call('POST', '/notes', { title, content_json: doc(text), ...extra })).body;

describe('přihlášení', () => {
  it('druhé založení správce neprojde', async () => {
    expect((await caller(ctx.app)('POST', '/setup', { setup_token: 'setup', email: 'x@example.com', display_name: 'X', password: 'dlouhe-heslo-9' })).status).toBe(409);
  });
  it('bez druhého faktoru se nikdo nedostane dál a kód nejde použít dvakrát', async () => {
    const c = caller(ctx.app);
    const l = await c('POST', '/auth/login', { email: jana.email, password: 'dlouhe-heslo-2' });
    expect(l.body.status).toBe('mfa_required');
    expect((await c('GET', '/me', undefined, { authorization: `Bearer ${l.body.login_token}` })).status).toBe(401);
    const { totpAt, currentStep } = ctx.m.crypto;
    // enable() already consumed the current step
    const code = totpAt(jana.secret, currentStep() + 1);
    expect((await c('POST', '/auth/mfa/verify', { login_token: l.body.login_token, code: code === '000000' ? '000001' : '000000' })).status).toBe(401);
    expect((await c('POST', '/auth/mfa/verify', { login_token: l.body.login_token, code })).body.status).toBe('ok');
    const l2 = await c('POST', '/auth/login', { email: jana.email, password: 'dlouhe-heslo-2' });
    expect((await c('POST', '/auth/mfa/verify', { login_token: l2.body.login_token, code })).status).toBe(401);
  });
  it('odmítne cizí web a neznámé heslo stejnou odpovědí', async () => {
    expect((await jana.call('POST', '/notes', { title: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    const a = await caller(ctx.app)('POST', '/auth/login', { email: jana.email, password: 'spatne' });
    const b = await caller(ctx.app)('POST', '/auth/login', { email: 'nikdo@example.com', password: 'spatne' });
    expect([a.status, a.body]).toEqual([b.status, b.body]);
  });
  it('spáruje zařízení, odpojené dostane pokyn ke smazání dat', async () => {
    const p = (await host.call('POST', '/me/devices/pairing')).body;
    const c = caller(ctx.app);
    const l = await c('POST', '/auth/login', { email: host.email, password: 'dlouhe-heslo-2', device: { pairing_code: p.code, name: 'Telefon', platform: 'ios' } });
    const { totpAt, currentStep } = ctx.m.crypto;
    const v = await c('POST', '/auth/mfa/verify', { login_token: l.body.login_token, code: totpAt(host.secret, currentStep() + 1) });
    const phone = caller(ctx.app, '', { authorization: `Bearer ${v.body.access_token}` });
    expect((await phone('GET', '/me')).body.email).toBe(host.email);
    await host.call('DELETE', `/me/devices/${v.body.device_id}`);
    const r = await phone('GET', '/me');
    expect(r.body.error).toMatchObject({ code: 'device_revoked', details: { wipe_local_data: true } });
  });
  it('citlivá akce chce čerstvý druhý faktor', async () => {
    await ctx.m.db.db.run(ctx.m.db.sql`update sessions set mfa_at = now() - interval '1 hour' where user_id = ${ctx.admin.id}`);
    expect((await ctx.admin.call('POST', '/admin/invites', { email: 'n@example.com' })).body.error.code).toBe('step_up_required');
    const { totpAt, currentStep } = ctx.m.crypto;
    expect((await ctx.admin.call('POST', '/auth/step-up', { code: totpAt(ctx.admin.secret, currentStep() + 1) })).status).toBe(200);
    expect((await ctx.admin.call('POST', '/admin/invites', { email: 'n@example.com' })).status).toBe(201);
  });
  it('posledního správce nejde zablokovat ani degradovat a běžný uživatel do správy nesmí', async () => {
    expect((await ctx.admin.call('PATCH', `/admin/users/${ctx.admin.id}`, { role: 'user' })).status).toBe(422);
    expect((await ctx.admin.call('PATCH', `/admin/users/${ctx.admin.id}`, { status: 'blocked' })).status).toBe(422);
    for (const url of ['/admin/users', '/admin/status', '/admin/audit', '/admin/backups', '/admin/update']) expect((await jana.call('GET', url)).status, url).toBe(403);
  });
});

describe('poznámky', () => {
  it('zvyšuje revizi, hlásí střet a uchová verze', async () => {
    const n = await note(jana, 'Smlouva');
    expect(n).toMatchObject({ revision: 1, plaintext: 'obsah', access: 'manage', effective_knowledge_policy: 'private' });
    const u = await jana.call('PATCH', `/notes/${n.id}`, { base_revision: 1, content_json: doc('nové') });
    expect(u.body).toMatchObject({ id: n.id, revision: 2 });
    const c = await jana.call('PATCH', `/notes/${n.id}`, { base_revision: 1, content_json: doc('střet') });
    expect(c.status).toBe(409);
    expect(c.body.error).toMatchObject({ code: 'revision_conflict', details: { current_revision: 2 } });
    expect((await jana.call('PATCH', `/notes/${n.id}`, { content_json: doc('bez revize') })).status).toBe(422);
    await ctx.m.db.db.run(ctx.m.db.sql`update versions set created_at = now() - interval '1 hour' where object_id = ${n.id}`);
    await jana.call('PATCH', `/notes/${n.id}`, { base_revision: 2, content_json: doc('třetí') });
    const v = (await jana.call('GET', `/notes/${n.id}/versions`)).body.items;
    expect(v.map((x: any) => x.revision)).toEqual([3, 2]);
    const r = await jana.call('POST', `/notes/${n.id}/versions/2/restore`);
    expect(r.body).toMatchObject({ plaintext: 'nové', revision: 4 });
    const same = await jana.call('PATCH', `/notes/${n.id}`, { base_revision: 4, content_json: doc('nové') });
    expect(same.body.revision).toBe(4);
  });
  it('cizí poznámka se tváří, že neexistuje', async () => {
    const n = await note(jana, 'Tajné');
    for (const [m, url, b] of [['GET', `/notes/${n.id}`], ['PATCH', `/notes/${n.id}`, { title: 'x' }], ['DELETE', `/notes/${n.id}`], ['GET', `/notes/${n.id}/versions`], ['GET', `/objects/${n.id}`], ['POST', `/objects/${n.id}/shares`, { kind: 'link' }], ['POST', '/reminders', { object_id: n.id, remind_at: '2030-01-01T00:00:00Z' }], ['POST', `/notes/${n.id}/copy`, {}]] as const) {
      expect((await ctx.admin.call(m, url, b)).status, `${m} ${url}`).toBe(404);
    }
    expect((await ctx.admin.call('GET', '/search?q=Tajn%C3%A9')).body.items).toEqual([]);
    expect((await ctx.admin.call('POST', '/notes', { title: 'x', notebook_id: n.notebook_id })).status).toBe(404);
  });
  it('koš smaže i přílohy a obnoví jen to, co smazal', async () => {
    const nb = (await jana.call('POST', '/notebooks', { title: 'Dočasný' })).body;
    expect((await jana.call('GET', `/notebooks/${nb.id}`)).body.note_count).toBe(0);
    const a = await note(jana, 'A', 'a', { notebook_id: nb.id });
    const b = await note(jana, 'B', 'b', { notebook_id: nb.id });
    const f = (await uploadFile(jana, 'p.txt', 'text přílohy', `?parent_id=${a.id}`)).body;
    await jana.call('DELETE', `/notes/${b.id}`);
    await jana.call('DELETE', `/notebooks/${nb.id}`);
    expect((await jana.call('GET', `/files/${f.id}`)).body.state).toBe('trashed');
    await jana.call('POST', `/objects/${nb.id}/restore`);
    expect((await jana.call('GET', `/notes/${a.id}`)).body.state).toBe('active');
    expect((await jana.call('GET', `/files/${f.id}`)).body.state).toBe('active');
    expect((await jana.call('GET', `/notes/${b.id}`)).body.state).toBe('trashed');
    await jana.call('DELETE', `/notebooks/${nb.id}`);
    await jana.call('POST', `/objects/${a.id}/restore`);
    const back = (await jana.call('GET', `/notes/${a.id}`)).body;
    expect(back.state).toBe('active');
    expect(back.notebook_id).not.toBe(nb.id);
    await jana.call('DELETE', `/notes/${a.id}?permanent=true`);
    expect((await jana.call('GET', `/files/${f.id}`)).status).toBe(404);
  });
  it('stránkuje podle názvu bez vynechání a štítky se dědí ve stromu', async () => {
    const nb = (await jana.call('POST', '/notebooks', { title: 'Stránky' })).body;
    const parent = (await jana.call('POST', '/tags', { title: 'Auto' })).body;
    const child = (await jana.call('POST', '/tags', { title: 'Servis', parent_id: parent.id })).body;
    for (const t of ['čáp', 'cizí', 'žák', 'auto', 'chata']) await note(jana, t, 'x', { notebook_id: nb.id, tag_ids: t === 'auto' ? [child.id] : [] });
    const seen: string[] = [];
    let cursor = '';
    do {
      const p = (await jana.call('GET', `/notes?notebook_id=${nb.id}&sort=title&limit=2${cursor && `&cursor=${cursor}`}`)).body;
      seen.push(...p.items.map((i: any) => i.title));
      cursor = p.next_cursor;
    } while (cursor);
    expect(seen).toEqual(['auto', 'cizí', 'čáp', 'chata', 'žák']);
    const by = [];
    cursor = '';
    do {
      const p = (await jana.call('GET', `/notes?notebook_id=${nb.id}&limit=2${cursor && `&cursor=${cursor}`}`)).body;
      by.push(...p.items.map((i: any) => i.title));
      cursor = p.next_cursor;
    } while (cursor);
    expect(new Set(by).size).toBe(5);
    expect((await jana.call('GET', `/notes?tag_id=${parent.id}`)).body.items.map((i: any) => i.title)).toEqual(['auto']);
    expect((await jana.call('POST', '/tags', { title: 'AUTO' })).status).toBe(409);
    await jana.call('DELETE', `/tags/${parent.id}`);
    expect((await jana.call('GET', `/tags/${child.id}`)).body.parent_id).toBe(null);
  });
  it('sloučí, zkopíruje, použije šablonu a zná zpětné odkazy', async () => {
    const a = await note(jana, 'První', 'jedna');
    const b = await note(jana, 'Druhá', 'dva');
    const link = (await jana.call('POST', '/notes', { title: 'Odkaz', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'noteLink', attrs: { note_id: a.id, label: 'První' } }] }] } })).body;
    expect((await jana.call('GET', `/notes/${a.id}/backlinks`)).body.items.map((i: any) => i.id)).toEqual([link.id]);
    const m = await jana.call('POST', '/notes/merge', { note_ids: [a.id, b.id] });
    expect(m.body.plaintext).toMatch(/jedna[\s\S]*Druhá[\s\S]*dva/);
    expect((await jana.call('GET', `/notes/${b.id}`)).body.state).toBe('trashed');
    const t = (await jana.call('POST', `/notes/${a.id}/save-as-template`, { title: 'Šablona' })).body;
    expect((await jana.call('POST', `/templates/${t.id}/use`, { title: 'Ze šablony' })).body.plaintext).toBe(m.body.plaintext);
  });
});

describe('hledání', () => {
  it('najde pády, slova bez diakritiky, filtry a zvýrazní nález', async () => {
    await note(jana, 'Pojistka', 'Zaplatit fakturou za opravu střechy');
    const s = async (q: string) => (await jana.call('GET', `/search?q=${encodeURIComponent(q)}`)).body.items;
    expect((await s('faktury strecha'))[0].object.title).toBe('Pojistka');
    const hit = (await s('střecha'))[0];
    const [from, to] = hit.snippet.highlights[0];
    expect(hit.snippet.text.slice(from, to)).toBe('střechy');
    expect(await s('faktury -strecha')).toEqual([]);
    expect((await s('intitle:pojistky')).length).toBe(1);
    expect((await s('"za opravu"')).length).toBe(1);
    expect((await s('created:day-1 pojistka')).length).toBe(1);
    expect((await jana.call('GET', '/search?q=created:nesmysl')).status).toBe(422);
    for (const evil of ["'", '\\', ':*', '& |', "a'b", '%', '"', 'tag:"', '-', '!', '<->']) expect((await jana.call('GET', `/search?q=${encodeURIComponent(evil)}`)).status, evil).toBe(200);
  });
});

describe('úkoly a připomínky', () => {
  it('opakovaný úkol se posune a připomínka dorazí jednou', async () => {
    const n = await note(jana, 'S úkolem');
    const t = (await jana.call('POST', '/tasks', { title: 'Zálohy', parent_id: n.id, due_at: '2026-01-05T08:00:00Z', repeat_rule: 'FREQ=WEEKLY' })).body;
    expect(t.note_id).toBe(n.id);
    const done = (await jana.call('PATCH', `/tasks/${t.id}`, { done: true })).body;
    expect(done.done).toBe(false);
    expect(Date.parse(done.due_at)).toBeGreaterThan(Date.now());
    await jana.call('POST', '/reminders', { object_id: t.id, remind_at: new Date(Date.now() - 1000).toISOString(), message: 'teď' });
    await ctx.m.worker.dueReminders();
    await ctx.m.worker.dueReminders();
    const list = (await jana.call('GET', '/notifications')).body.items.filter((x: any) => x.kind === 'reminder');
    expect(list.length).toBe(1);
    const tok = (await jana.call('POST', '/me/tokens', { name: 'kalendář', scope: 'calendar' })).body;
    const ics = await caller(ctx.app)('GET', new URL(tok.calendar_url).pathname);
    expect(ics.body).toContain('RRULE:FREQ=WEEKLY');
    expect((await caller(ctx.app)('GET', '/notes', undefined, { authorization: `Bearer ${tok.token}` })).status).toBe(403);
  });
});

describe('soubory', () => {
  it('filtruje podle typu, velikosti i stavu zpracování', async () => {
    const up = await uploadFile(jana, 'filtr.txt', 'filtrovaný text');
    const has = async (query: string) => {
      const list = await jana.call('GET', `/files?${query}`);
      expect(list.status).toBe(200);
      return list.body.items.some((x: { id: string }) => x.id === up.body.id);
    };
    expect(await has('mime=text/')).toBe(true);
    expect(await has('mime=image/')).toBe(false);
    expect(await has('min_size=5&unattached=true')).toBe(true);
    expect(await has('min_size=100000')).toBe(false);
    expect(await has('processing=failed')).toBe(false);
  });
  it('uloží, stáhne, nahradí a nikdy nespustí HTML', async () => {
    const up = await uploadFile(jana, 'stránka.html', '<script>alert(1)</script>');
    expect(up.status).toBe(201);
    const get = await jana.call('GET', `/files/${up.body.id}/content?inline=true`);
    expect(get.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(get.headers['content-disposition']).toMatch(/^attachment/);
    const part = await jana.call('GET', `/files/${up.body.id}/content`, undefined, { range: 'bytes=1-6' });
    expect([part.status, part.raw.toString()]).toEqual([206, 'script']);
    const v2 = await uploadFile(jana, 'stránka.html', 'nové', `?replace_file_id=${up.body.id}`);
    expect(v2.body).toMatchObject({ id: up.body.id, version: 2, revision: 2 });
    expect((await jana.call('GET', `/files/${up.body.id}/content?version=1`)).raw.toString()).toContain('alert');
    expect((await ctx.admin.call('GET', `/files/${up.body.id}/content`)).status).toBe(404);
    const link = (await jana.call('POST', `/files/${up.body.id}/link`)).body.url;
    expect((await caller(ctx.app)('GET', new URL(link).pathname)).raw.toString()).toBe('nové');
    expect((await caller(ctx.app)('GET', `${new URL(link).pathname}x`)).status).toBe(404);
  });
  it('nahraje po částech a hlídá navázání i limit', async () => {
    const data = Buffer.alloc(300_000, 'ab');
    const u = (await jana.call('POST', '/uploads', { filename: 'velký.bin', size_bytes: data.length })).body;
    const oct = { 'content-type': 'application/octet-stream' };
    expect((await jana.call('PUT', `/uploads/${u.id}?offset=0`, data.subarray(0, 100_000), oct)).body.received_bytes).toBe(100_000);
    expect((await jana.call('PUT', `/uploads/${u.id}?offset=0`, data.subarray(0, 10), oct)).body.error.details.received_bytes).toBe(100_000);
    const end = await jana.call('PUT', `/uploads/${u.id}?offset=100000`, data.subarray(100_000), oct);
    expect(end.body.file).toMatchObject({ size_bytes: data.length, sha256: ctx.m.crypto.sha256(data) });
    await ctx.admin.call('PATCH', `/admin/users/${jana.id}`, { storage_quota_bytes: 10 });
    expect((await uploadFile(jana, 'x.txt', 'moc dat')).body.error.code).toBe('quota_exceeded');
    await ctx.admin.call('PATCH', `/admin/users/${jana.id}`, { storage_quota_bytes: null });
  });
  it('soubor vložený do dvou poznámek má v každé vlastní kopii', async () => {
    const f = (await uploadFile(jana, 'foto.txt', 'x')).body;
    const content = { type: 'doc', content: [{ type: 'fileAttachment', attrs: { file_id: f.id, filename: 'foto.txt' } }] };
    const a = (await jana.call('POST', '/notes', { title: 'A', content_json: content })).body;
    const b = (await jana.call('POST', '/notes', { title: 'B', content_json: content })).body;
    expect(a.file_ids).toEqual([f.id]);
    expect(b.file_ids.length).toBe(1);
    expect(b.file_ids[0]).not.toBe(f.id);
    expect(b.content_json.content[0].attrs.file_id).toBe(b.file_ids[0]);
  });
});

describe('sdílení', () => {
  it('čtenář čte, neupravuje a po odebrání nevidí nic', async () => {
    const n = await note(jana, 'Sdílená');
    const f = (await uploadFile(jana, 's.txt', 'příloha', `?parent_id=${n.id}`)).body;
    const s = (await jana.call('POST', `/objects/${n.id}/shares`, { kind: 'user', user_id: host.id, permission: 'edit' })).body;
    expect((await host.call('GET', `/notes/${n.id}`)).body.access).toBe('read'); // guests never edit
    expect((await host.call('PATCH', `/notes/${n.id}`, { title: 'x' })).status).toBe(403);
    expect((await host.call('GET', `/files/${f.id}/content`)).status).toBe(200);
    const adm = (await jana.call('POST', `/objects/${n.id}/shares`, { kind: 'user', user_id: ctx.admin.id, permission: 'edit' })).body;
    expect((await ctx.admin.call('PATCH', `/notes/${n.id}`, { title: 'Upraveno' })).status).toBe(200);
    expect((await ctx.admin.call('PATCH', `/notes/${n.id}`, { knowledge_policy: 'automatic' })).status).toBe(403);
    expect((await ctx.admin.call('POST', `/objects/${n.id}/shares`, { kind: 'link' })).status).toBe(403);
    expect((await ctx.admin.call('DELETE', `/notes/${n.id}?permanent=true`)).status).toBe(403);
    await jana.call('DELETE', `/shares/${s.id}`);
    await jana.call('DELETE', `/shares/${adm.id}`);
    expect((await host.call('GET', `/notes/${n.id}`)).status).toBe(404);
    expect((await host.call('GET', `/files/${f.id}/content`)).status).toBe(404);
  });
  it('veřejný odkaz chrání heslo a přílohy jdou jen přes něj', async () => {
    const n = await note(jana, 'Veřejná <b>');
    const f = (await uploadFile(jana, 'v.txt', 'veřejná příloha', `?parent_id=${n.id}`)).body;
    await jana.call('PATCH', `/notes/${n.id}`, { base_revision: 1, content_json: { type: 'doc', content: [{ type: 'fileAttachment', attrs: { file_id: f.id, filename: 'v.txt' } }] } });
    const s = (await jana.call('POST', `/objects/${n.id}/shares`, { kind: 'link', password: 'heslo' })).body;
    const token = s.target.url.split('/').at(-1);
    const anon = caller(ctx.app);
    expect((await anon('GET', `/public/shares/${token}`)).body.error.code).toBe('password_required');
    const ok = await anon('GET', `/public/shares/${token}`, undefined, { 'x-share-password': 'heslo' });
    const href = /href="([^"]+)"/.exec(ok.body.html)![1]!;
    expect((await anon('GET', href)).raw.toString()).toBe('veřejná příloha');
    await jana.call('DELETE', `/shares/${s.id}`);
    expect((await anon('GET', href)).status).toBe(404);
  });
});

describe('synchronizace zařízení', () => {
  it('offline změny jsou opakovatelné, střet vytvoří kopii a odebrané položky se ohlásí', async () => {
    const snap = (await jana.call('GET', '/sync/snapshot?limit=500')).body;
    expect(snap.next_page).toBe(null);
    const id = randomUUID();
    const op = { op: 'create', op_id: randomUUID(), id, object_type: 'note', fields: { title: 'Z letadla', content_json: doc('jedna') } };
    const first = (await jana.call('POST', '/sync/push', { operations: [op] })).body.results[0];
    expect((await jana.call('POST', '/sync/push', { operations: [op] })).body.results[0]).toEqual(first);
    await jana.call('PATCH', `/notes/${id}`, { base_revision: 1, content_json: doc('dvě') });
    const c = (await jana.call('POST', '/sync/push', { operations: [{ op: 'update', op_id: randomUUID(), id, base_revision: 1, fields: { content_json: doc('jiné dvě') } }, { op: 'update', op_id: randomUUID(), id: randomUUID(), base_revision: 1, fields: { title: 'x' } }] })).body.results;
    expect(c.map((r: any) => r.status)).toEqual(['conflict_copy', 'rejected']);
    expect((await jana.call('GET', `/notes/${c[0].copy_id}`)).body.plaintext).toBe('jiné dvě');
    const ch = (await jana.call('GET', `/sync/changes?cursor=${snap.cursor}`)).body;
    expect(ch.items.map((i: any) => i.id)).toEqual(expect.arrayContaining([id, c[0].copy_id]));
    await jana.call('DELETE', `/notes/${id}?permanent=true`);
    const ch2 = (await jana.call('GET', `/sync/changes?cursor=${ch.next_cursor}`)).body;
    expect(ch2.removed).toContain(id);
    expect((await host.call('GET', `/sync/changes?cursor=${snap.cursor}`)).status).toBe(400);
  });
  it('po odebrání sdílení zařízení smaže kopii', async () => {
    const n = await note(jana, 'Půjčená');
    const s = (await jana.call('POST', `/objects/${n.id}/shares`, { kind: 'user', user_id: host.id })).body;
    const cur = (await host.call('GET', '/sync/snapshot')).body;
    expect(cur.items.map((i: any) => i.id)).toContain(n.id);
    await jana.call('DELETE', `/shares/${s.id}`);
    expect((await host.call('GET', `/sync/changes?cursor=${cur.cursor}`)).body.removed).toEqual([n.id]);
    expect((await ctx.admin.call('GET', `/sync/snapshot`)).body.items.map((i: any) => i.id)).not.toContain(n.id);
  });
});

describe('prostory', () => {
  it('role platí a obsah odcházejícího jde předat', async () => {
    const ws = (await jana.call('POST', '/workspaces', { title: 'Firma' })).body;
    expect(ws).toMatchObject({ kind: 'shared', my_role: 'owner', knowledge_policy: 'private' });
    await jana.call('PUT', `/workspaces/${ws.id}/members/${ctx.admin.id}`, { role: 'viewer' });
    const n = (await jana.call('POST', '/notes', { title: 'Firemní', workspace_id: ws.id })).body;
    expect((await ctx.admin.call('GET', `/notes/${n.id}`)).body.access).toBe('read');
    expect((await ctx.admin.call('PATCH', `/notes/${n.id}`, { title: 'x' })).status).toBe(403);
    expect((await jana.call('PUT', `/workspaces/${ws.id}/members/${jana.id}`, { role: 'editor' })).status).toBe(422);
    expect((await jana.call('PUT', `/workspaces/${jana.ws}/members/${ctx.admin.id}`, { role: 'viewer' })).status).toBe(422);
    const t = await ctx.admin.call('POST', `/admin/users/${jana.id}/transfer`, { to_user_id: ctx.admin.id });
    expect(t.body.workspaces).toBe(1);
    expect((await ctx.admin.call('GET', `/notes/${n.id}`)).body.access).toBe('manage');
    expect((await jana.call('GET', `/notes/${n.id}`)).status).toBe(404);
  });
  it('host nic nevytvoří', async () => {
    for (const [url, b] of [['/notes', { title: 'x' }], ['/workspaces', { title: 'x' }], ['/capture', { title: 'x' }], ['/tasks', { title: 'x' }]] as const) expect((await host.call('POST', url, b)).status, url).toBe(403);
    expect((await uploadFile(host, 'a.txt', 'x')).status).toBe(403);
  });
});

it('trvalé mazání uvolní soubor z disku až po lhůtě', async () => {
  const f = (await uploadFile(jana, 'pryč.txt', `unikát ${randomUUID()}`)).body;
  await jana.call('DELETE', `/files/${f.id}?permanent=true`);
  await ctx.m.worker.cleanBlobs();
  const { blobPath } = await import('../src/storage.ts');
  const { existsSync } = await import('node:fs');
  expect(existsSync(blobPath(f.sha256))).toBe(true);
  await ctx.m.db.db.run(ctx.m.db.sql`update blobs set unreferenced_since = now() - interval '31 days' where sha256 = ${f.sha256}`);
  await ctx.m.worker.cleanBlobs();
  expect(existsSync(blobPath(f.sha256))).toBe(false);
});

it('aktualizaci spustí jen správce a jen na ohlášenou verzi', async () => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const step = await ctx.admin.call('GET', '/admin/update');
  expect(step.body).toMatchObject({ updater_ready: false, status: 'idle' });
  await writeFile(`${ctx.dir}/control/out/latest.json`, JSON.stringify({ version: '9.0.0', notes: 'Novinky', checked_at: new Date().toISOString() }));
  expect((await jana.call('POST', '/admin/update')).status).toBe(403);
  expect((await ctx.admin.call('POST', '/admin/update')).body).toMatchObject({ status: 'requested', available_version: '9.0.0' });
  expect(JSON.parse(await readFile(`${ctx.dir}/control/in/request.json`, 'utf8')).version).toBe('9.0.0');
  expect((await ctx.admin.call('POST', '/admin/update')).status).toBe(422);
});

it('webová aplikace se otevře na každé adrese, API ne', async () => {
  const get = (url: string) => ctx.app.inject({ url });
  for (const url of ['/', '/poznamky/123', '/s/abc']) {
    const r = await get(url);
    expect([r.statusCode, r.headers['content-type']], url).toEqual([200, 'text/html; charset=utf-8']);
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  }
  for (const url of ['/api/nic', '/chybi.js', '/../package.json', '/%2e%2e/package.json']) expect((await get(url)).statusCode, url).toBe(404);
});

it('rychlá podmínka viditelnosti dává stejný výsledek jako úplný výpočet práv', async () => {
  const { visible } = await import('../src/objects.ts');
  const { db, sql } = ctx.m.db;
  const n = await note(jana, 'Vypršelé sdílení');
  const s = (await jana.call('POST', `/objects/${n.id}/shares`, { kind: 'user', user_id: host.id })).body;
  await db.run(sql`update shares set expires_at = now() - interval '1 day' where id = ${s.id}`);
  await jana.call('POST', `/objects/${(await note(jana, 'Platné sdílení')).id}/shares`, { kind: 'user', user_id: host.id });
  for (const u of [ctx.admin, jana, host]) {
    const r = (await db.one(sql`select count(*) filter (where coalesce(${visible(u.id)}, false) <> (access_level(o, ${u.id}) >= 1)) as bad, count(*) filter (where ${visible(u.id)}) as seen from objects o`))!;
    expect(r.bad).toBe(0);
    expect(r.seen).toBeGreaterThan(0);
  }
});
