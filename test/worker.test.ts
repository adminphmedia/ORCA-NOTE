import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { doc, start, uploadFile, type Ctx, type User } from './helpers.ts';

// Needs tesseract, ocrmypdf and poppler: run it in the production image (see docs/vyvoj.md).
const hasTools = (() => { try { execFileSync('ocrmypdf', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

let ctx: Ctx;
let u: User;
beforeAll(async () => { ctx = await start(); u = ctx.admin; });
afterAll(() => ctx.close());
const work = async () => { while (await ctx.m.worker.runOne()) { /* next */ } };
const fixture = (n: string) => readFileSync(new URL(`fixtures/${n}`, import.meta.url));
const search = async (q: string) => (await u.call('GET', `/search?q=${encodeURIComponent(q)}`)).body.items;

it.skipIf(!hasTools)('ze skenu přečte český text a označí ho jako strojový', async () => {
  const png = (await uploadFile(u, 'sken.png', fixture('scan.png'))).body;
  const pdf = (await uploadFile(u, 'sken.pdf', fixture('scan.pdf'))).body;
  const broken = (await uploadFile(u, 'vadný.pdf', '%PDF-1.4 nesmysl')).body;
  for (let i = 0; i < 3; i++) { await work(); await ctx.m.db.db.run(ctx.m.db.sql`update jobs set run_at = now() - interval '1 s' where status = 'queued'`); }
  for (const f of [png, pdf]) {
    const r = (await u.call('GET', `/files/${f.id}`)).body;
    expect(r.text, f.filename).toMatch(/kontrola kotle/);
    expect(r).toMatchObject({ derived_text_kind: 'ocr', has_thumbnail: true });
    expect((await u.call('GET', `/files/${f.id}/thumbnail`)).status).toBe(200);
  }
  expect((await search('kontroly kotlů')).length).toBe(2);
  expect((await u.call('GET', `/files/${broken.id}`)).body.processing).toBe('failed');
  expect((await u.call('GET', `/files/${broken.id}/content`)).raw.toString()).toBe('%PDF-1.4 nesmysl');
}, 120_000);

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const enex = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd"><en-export export-date="20260101T000000Z" application="Evernote" version="10">
<note><title>Kotel &amp; topení</title><created>20190304T101112Z</created><updated>20200304T101112Z</updated><tag>dům</tag><tag>Servis</tag><note-attributes><author>Pavla</author><source-url>https://example.com/a?b=1&amp;c=2</source-url><reminder-time>20990101T080000Z</reminder-time></note-attributes>
<content><![CDATA[<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note><div>Filtr <b>vyměnit</b></div><en-media type="image/png" hash="${createHash('md5').update(png).digest('hex')}"/></en-note>]]></content>
<resource><data encoding="base64">
${png.toString('base64').replace(/(.{40})/g, '$1\n')}
</data><mime>image/png</mime><width>1</width><resource-attributes><file-name>štítek.png</file-name></resource-attributes></resource></note>
<note><title>Druhá</title><tag>dům</tag><content><![CDATA[<en-note><div>Text</div></en-note>]]></content></note></en-export>`;

it('import z Evernote zachová data, štítky, přílohy a opakování nic nezdvojí', async () => {
  const f = (await uploadFile(u, 'Domácnost.enex', enex)).body;
  const run = async () => { const t = (await u.call('POST', '/imports', { file_id: f.id, notebook_id: nb })).body; await work(); return (await u.call('GET', `/transfers/${t.id}`)).body; };
  const nb = (await u.call('POST', '/notebooks', { title: 'Import' })).body.id;
  const t = await run();
  expect(t).toMatchObject({ status: 'done', error: null });
  const list = (await u.call('GET', `/notes?notebook_id=${nb}`)).body.items;
  expect(list.length).toBe(2);
  const n = (await u.call('GET', `/notes/${list.find((x: any) => x.title === 'Kotel & topení').id}`)).body;
  expect(n).toMatchObject({ created_at: '2019-03-04T10:11:12.000Z', updated_at: '2020-03-04T10:11:12.000Z', source_url: 'https://example.com/a?b=1&c=2' });
  expect(n.tag_ids.length).toBe(2);
  expect(n.markdown).toBe(`Filtr **vyměnit**\n\n![štítek.png](orcanote://file/${n.file_ids[0]})`);
  expect((await u.call('GET', `/files/${n.file_ids[0]}/content`)).raw.equals(png)).toBe(true);
  expect((await u.call('GET', `/reminders?object_id=${n.id}`)).body.items.length).toBe(1);
  expect((await run()).result).toMatchObject({ notes: 0, skipped: 2 });
  expect((await u.call('GET', `/notes?notebook_id=${nb}`)).body.items.length).toBe(2);
  expect((await u.call('GET', '/tags')).body.items.length).toBe(2);
});

it('export ENEX se dá znovu importovat se stejným obsahem', async () => {
  const src = (await u.call('GET', '/notebooks')).body.items.find((n: any) => n.title === 'Import');
  const e = (await u.call('POST', '/exports', { format: 'enex', notebook_id: src.id })).body;
  await work();
  const zip = await u.call('GET', `/exports/${e.id}/download`);
  const path = join(ctx.dir, 'e.zip');
  writeFileSync(path, zip.raw);
  const names = execFileSync('python3', ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print("\\n".join(z.namelist()))', path]).toString().trim().split('\n');
  const file = names.find((n) => n.endsWith('.enex'))!;
  const data = execFileSync('python3', ['-c', 'import sys,zipfile;sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))', path, file]);
  const f = (await uploadFile(u, 'zpět.enex', data)).body;
  const t = (await u.call('POST', '/imports', { file_id: f.id })).body;
  await work();
  expect((await u.call('GET', `/transfers/${t.id}`)).body.status).toBe('done');
  const nb = (await u.call('GET', '/notebooks')).body.items.find((n: any) => n.title === 'zpět');
  const items = (await u.call('GET', `/notes?notebook_id=${nb.id}&sort=title`)).body.items;
  expect(items.map((i: any) => i.title)).toEqual(['Druhá', 'Kotel & topení']);
  const n = (await u.call('GET', `/notes/${items[1].id}`)).body;
  expect(n.plaintext).toContain('Filtr vyměnit');
  expect((await u.call('GET', `/files/${n.file_ids[0]}/content`)).raw.equals(png)).toBe(true);
  for (const format of ['markdown', 'html', 'json']) {
    const x = (await u.call('POST', '/exports', { format })).body;
    await work();
    expect((await u.call('GET', `/transfers/${x.id}`)).body.status, format).toBe('done');
  }
});

it('text z běžného souboru je hledatelný', async () => {
  await uploadFile(u, 'a.txt', 'Zahradní čerpadlo');
  await u.call('POST', '/notes', { title: 'x', content_json: doc('nic') });
  await work();
  expect((await search('čerpadla'))[0].object.object_type).toBe('file');
});
