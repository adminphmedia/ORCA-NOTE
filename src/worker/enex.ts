import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';
import { db, sql, transaction, type Row } from '../db.ts';
import { ApiError } from '../errors.ts';
import { cleanName, createFile, mimeFor } from '../files.ts';
import { emptyDoc, fromHtml, safeUrl, walk } from '../lib/richtext.ts';
import { createObject, ensureTags, setState, updateObject, type Actor } from '../objects.ts';
import { adopt, blobPath, tmpDir } from '../storage.ts';
import { checkQuota } from '../users.ts';

interface Resource { data: Buffer; mime: string; filename: string }
interface EnexTask { title: string; done: boolean; due: string | null; remind: string | null }
interface EnexNote { title: string; content: string; created?: string | undefined; updated?: string | undefined; tags: string[]; attrs: Row; resources: Resource[]; tasks: EnexTask[] }

export function enexDate(v: string | undefined): string | undefined {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(v?.trim() ?? '');
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : undefined;
}

/** Reads notes one by one, so a multi-gigabyte export never sits in memory as a whole. */
export async function* readEnex(path: string): AsyncGenerator<EnexNote> {
  const parser = new SaxesParser();
  const stack: string[] = [];
  const ready: EnexNote[] = [];
  let note: EnexNote | undefined;
  let resource: Row | undefined;
  let task: Row | undefined;
  let text: string[] = [];
  let failure: Error | undefined;
  parser.on('error', (e) => { failure ??= e; });
  parser.on('opentag', (t) => {
    stack.push(t.name);
    text = [];
    if (t.name === 'note') note = { title: '', content: '', tags: [], attrs: {}, resources: [], tasks: [] };
    else if (t.name === 'resource') resource = {};
    else if (t.name === 'task') task = {};
  });
  parser.on('text', (t) => { text.push(t); });
  parser.on('cdata', (t) => { text.push(t); });
  parser.on('closetag', (t) => {
    stack.pop();
    const parent = stack.at(-1);
    const value = text.join('');
    text = [];
    if (!note) return;
    if (t.name === 'note') { ready.push(note); note = undefined; }
    else if (t.name === 'resource') {
      if (resource!.data) note.resources.push({ data: resource!.data, mime: resource!.mime ?? 'application/octet-stream', filename: resource!['file-name'] ?? '' });
      resource = undefined;
    } else if (t.name === 'task') {
      note.tasks.push({ title: task!.title ?? '', done: task!.taskStatus === 'completed', due: enexDate(task!.dueDate) ?? null, remind: enexDate(task!.reminderDate) ?? null });
      task = undefined;
    } else if (resource) resource[t.name] = t.name === 'data' ? Buffer.from(value, 'base64') : value.trim();
    else if (task) task[t.name] = value.trim();
    else if (parent === 'note') {
      if (t.name === 'title') note.title = value.trim();
      else if (t.name === 'content') note.content = value;
      else if (t.name === 'tag') note.tags.push(value.trim());
      else if (t.name === 'created') note.created = enexDate(value);
      else if (t.name === 'updated') note.updated = enexDate(value);
    } else if (parent === 'note-attributes') note.attrs[t.name] = value.trim();
  });
  for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
    parser.write(chunk as string);
    if (failure) throw new Error(`Soubor ENEX je poškozený: ${failure.message}`);
    while (ready.length) yield ready.shift()!;
  }
  parser.close();
  while (ready.length) yield ready.shift()!;
}

async function importNote(actor: Actor, notebookId: string, n: EnexNote): Promise<{ id: string; files: number; tasks: number; links: boolean } | null> {
  const temps: string[] = [];
  const h = createHash('sha256').update(JSON.stringify([n.title, n.created, n.content, n.tags]));
  for (const r of n.resources) h.update(createHash('sha256').update(r.data).digest());
  const importKey = h.digest('hex');
  try {
    return await transaction(async (tx) => {
      // Running an interrupted or repeated import again only adds what is missing.
      if (await tx.one(sql`select 1 from objects where workspace_id = (select workspace_id from objects where id = ${notebookId}) and data ? 'import_key' and data->>'import_key' = ${importKey} and state in ('active','archived') limit 1`)) return null;
      const id = randomUUID();
      const note = await createObject(tx, actor, { id, object_type: 'note', notebook_id: notebookId, title: n.title || 'Bez názvu', content_json: emptyDoc(), created_at: n.created, updated_at: n.updated ?? n.created });
      const media = new Map<string, { file_id: string; filename: string; mime_type: string }>();
      let index = 0;
      for (const r of n.resources) {
        index++;
        await checkQuota(tx, actor.userId, r.data.length);
        const path = join(tmpDir(), randomUUID());
        temps.push(path);
        await writeFile(path, r.data, { mode: 0o640 });
        const md5 = createHash('md5').update(r.data).digest('hex');
        const stored = await adopt(tx, path);
        const filename = cleanName(r.filename || `priloha-${index}.${r.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin'}`);
        const mime_type = mimeFor(filename, r.mime);
        const file_id = await createFile(tx, actor, { filename, mime_type, parent_id: id, created_at: n.created }, stored);
        media.set(md5, { file_id, filename, mime_type });
      }
      let links = false;
      const doc = fromHtml(n.content, { media: (h) => media.get(h), onNoteLink: () => { links = true; } });
      const source = safeUrl(n.attrs['source-url']);
      await updateObject(tx, actor, id, {
        content_json: doc, tag_ids: await ensureTags(tx, actor, note.workspace_id, n.tags), updated_at: n.updated ?? n.created,
        data: { ...(source && /^https?:/.test(source) ? { source_url: source } : {}), ...(n.attrs.author ? { author: n.attrs.author.slice(0, 500) } : {}),
          ...(Number.isFinite(parseFloat(n.attrs.latitude)) ? { location: { latitude: parseFloat(n.attrs.latitude), longitude: parseFloat(n.attrs.longitude) } } : {}) },
      });
      for (const t of n.tasks) {
        const o = await createObject(tx, actor, { object_type: 'task', parent_id: id, title: t.title, data: { done: t.done, priority: 'normal', due_at: t.due } });
        if (t.remind && !t.done && t.remind > new Date().toISOString()) await tx.run(sql`insert into reminders (user_id, object_id, remind_at) values (${actor.userId}, ${o.id}, ${t.remind})`);
      }
      await tx.run(sql`update objects set data = data || jsonb_build_object('import_key', ${importKey}::text) where id = ${id}`);
      const remind = enexDate(n.attrs['reminder-time']);
      if (remind && !n.attrs['reminder-done-time']) await tx.run(sql`insert into reminders (user_id, object_id, remind_at, notified_at) values (${actor.userId}, ${id}, ${remind}, case when ${remind}::timestamptz < now() then now() end)`);
      return { id, files: n.resources.length, tasks: n.tasks.length, links };
    });
  } finally {
    await Promise.all(temps.map((t) => rm(t, { force: true })));
  }
}

/** Evernote exports links between notes without IDs; the link text is matched to a unique title. */
async function linkNotes(actor: Actor, ids: string[], notebookId: string): Promise<{ linked: number; unresolved: number }> {
  const titles = new Map<string, string | null>();
  for (const r of await db.query(sql`select id, title from objects where object_type = 'note' and state = 'active' and workspace_id = (select workspace_id from objects where id = ${notebookId})`)) titles.set(r.title, titles.has(r.title) ? null : r.id);
  let linked = 0;
  let unresolved = 0;
  for (const id of ids) {
    await transaction(async (tx) => {
      const row = (await tx.one(sql`select c.content_json, o.updated_at from contents c join objects o on o.id = c.object_id where c.object_id = ${id}`))!;
      let changed = false;
      walk(row.content_json, (n) => {
        if (n.type !== 'noteLink' || n.attrs?.note_id) return;
        const target = titles.get(n.attrs?.label ?? '');
        if (target) { n.attrs!.note_id = target; linked++; changed = true; } else unresolved++;
      });
      if (changed) await updateObject(tx, actor, id, { content_json: row.content_json, updated_at: row.updated_at });
    });
  }
  return { linked, unresolved };
}

export async function importEnex(transferId: string): Promise<Row> {
  const t = (await db.one(sql`select t.*, u.role from transfers t join users u on u.id = t.user_id where t.id = ${transferId}`))!;
  const actor: Actor = { userId: t.user_id, role: t.role };
  const file = await db.one(sql`select f.sha256 from files f join objects o on o.id = f.object_id where o.id = ${t.params.file_id} and f.current and access_level(o, ${t.user_id}) >= 1`);
  if (!file) throw new Error('Nahraný soubor už neexistuje.');
  const result = { notes: 0, skipped: 0, files: 0, tasks: 0, links: 0, unresolved_links: 0, notebook_id: t.params.notebook_id, failed: [] as { title: string; error: string }[] };
  const withLinks: string[] = [];
  const save = () => db.run(sql`update transfers set result = ${JSON.stringify(result)}::jsonb where id = ${transferId}`);
  for await (const n of readEnex(blobPath(file.sha256))) {
    try {
      const r = await importNote(actor, t.params.notebook_id, n);
      if (!r) { result.skipped++; continue; }
      result.notes++;
      result.files += r.files;
      result.tasks += r.tasks;
      if (r.links) withLinks.push(r.id);
    } catch (err) {
      if (!(err instanceof ApiError)) console.error('Import poznámky selhal', (err as Error).message);
      result.failed.push({ title: n.title.slice(0, 200), error: err instanceof ApiError ? err.message : 'Poznámku se nepodařilo převést.' });
    }
    if ((result.notes + result.failed.length) % 20 === 0) await save();
  }
  const links = await linkNotes(actor, withLinks, t.params.notebook_id);
  result.links = links.linked;
  result.unresolved_links = links.unresolved;
  // The uploaded export would only take up space twice.
  await transaction((tx) => setState(tx, actor, t.params.file_id, 'trashed', 'file'));
  return result;
}
