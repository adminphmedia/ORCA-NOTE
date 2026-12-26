import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { config, VERSION } from '../config.ts';
import { db, empty, sql, type Row } from '../db.ts';
import { cleanName } from '../files.ts';
import { escapeHtml, toHtml, toMarkdown } from '../lib/richtext.ts';
import { loadObjects, type Actor } from '../objects.ts';
import { blobPath } from '../storage.ts';

const enexStamp = (iso: string) => iso.replace(/[-:]|\.\d{3}/g, '');

async function md5(path: string): Promise<string> {
  const h = createHash('md5');
  for await (const c of createReadStream(path)) h.update(c as Buffer);
  return h.digest('hex');
}

async function* enexFile(notes: Row[], load: (id: string) => Promise<{ note: Row; files: Row[]; tags: string[] }>): AsyncGenerator<string> {
  yield `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">\n<en-export application="ORCA NOTE" version="${VERSION}">\n`;
  for (const { id } of notes) {
    const { note, files, tags } = await load(id);
    const hashes = new Map<string, Row & { md5: string }>();
    for (const f of files) hashes.set(f.id, { ...f, md5: await md5(blobPath(f.sha256)) });
    const body = toHtml(note.content_json, {
      fileUrl: () => undefined,
      override: (n, children) => {
        if (n.type === 'image' || n.type === 'fileAttachment') {
          const f = hashes.get(n.attrs?.file_id);
          return f ? `<en-media type="${escapeHtml(f.mime_type)}" hash="${f.md5}"/>` : '';
        }
        if (n.type === 'taskList') return children();
        if (n.type === 'taskItem') return `<div><en-todo checked="${!!n.attrs?.checked}"/>${children().replace(/^<p>|<\/p>$/g, '')}</div>`;
        if (n.type === 'encryptedBlock' && n.attrs?.format === 'evernote') return `<en-crypt cipher="${escapeHtml(n.attrs.cipher)}" hint="${escapeHtml(n.attrs.hint)}">${escapeHtml(n.attrs.ciphertext)}</en-crypt>`;
        if (n.type === 'details' || n.type === 'detailsSummary') return `<div>${children()}</div>`;
        return undefined;
      },
    });
    const enml = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd"><en-note>${body}</en-note>`;
    yield `<note><title>${escapeHtml(note.title)}</title><created>${enexStamp(note.created_at)}</created><updated>${enexStamp(note.updated_at)}</updated>${tags.map((t) => `<tag>${escapeHtml(t)}</tag>`).join('')}`
      + `${note.source_url ? `<note-attributes><source-url>${escapeHtml(note.source_url)}</source-url></note-attributes>` : ''}<content><![CDATA[${enml.replaceAll(']]>', ']]]]><![CDATA[>')}]]></content>`;
    for (const f of hashes.values()) {
      yield `<resource><data encoding="base64">\n`;
      // 3-byte alignment keeps every chunk a valid base64 fragment.
      let rest = Buffer.alloc(0);
      for await (const c of createReadStream(blobPath(f.sha256))) {
        const buf = Buffer.concat([rest, c as Buffer]);
        const cut = buf.length - (buf.length % 3);
        yield buf.subarray(0, cut).toString('base64');
        rest = buf.subarray(cut);
      }
      yield `${rest.toString('base64')}\n</data><mime>${escapeHtml(f.mime_type)}</mime><resource-attributes><file-name>${escapeHtml(f.filename)}</file-name></resource-attributes></resource>`;
    }
    yield '</note>\n';
  }
  yield '</en-export>\n';
}

export async function runExport(transferId: string): Promise<{ path: string; result: Row }> {
  const t = (await db.one(sql`select t.*, u.role from transfers t join users u on u.id = t.user_id where t.id = ${transferId}`))!;
  const actor: Actor = { userId: t.user_id, role: t.role };
  const p = t.params as { workspace_id?: string; notebook_id?: string; note_ids?: string[] };
  const notes = await loadObjects(db, actor, {
    where: sql`o.object_type = 'note' and o.state in ('active','archived') ${p.workspace_id ? sql`and o.workspace_id = ${p.workspace_id}` : empty} ${p.notebook_id ? sql`and o.notebook_id = ${p.notebook_id}` : empty} ${p.note_ids ? sql`and o.id = any (${p.note_ids})` : empty}`,
    order: sql`o.created_at`,
  });
  const notebooks = new Map((await db.query(sql`select id, title from objects where object_type = 'notebook'`)).map((n) => [n.id, n.title]));
  const load = async (id: string) => {
    const [note] = await loadObjects(db, actor, { where: sql`o.id = ${id}`, content: true });
    const files = await db.query(sql`select o.id, f.sha256, f.filename, f.mime_type, f.size from objects o join files f on f.object_id = o.id and f.current where o.parent_id = ${id} and o.object_type = 'file' and o.state in ('active','archived') order by o.created_at`);
    const tags = (await db.query(sql`select title from objects where id = any (${note!.tag_ids}) order by title`)).map((r) => r.title as string);
    return { note: note!, files, tags };
  };

  const dir = join(config.dataDir, 'exports');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${transferId}.zip`);
  const zip = new yazl.ZipFile();
  const done = pipeline(zip.outputStream, createWriteStream(path, { mode: 0o640 }));
  const used = new Set<string>();
  const unique = (name: string) => {
    let candidate = name;
    for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${name} (${i})`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
  let fileCount = 0;
  if (t.format === 'enex') {
    const groups = Map.groupBy(notes, (n) => n.notebook_id as string);
    for (const [nb, list] of groups) zip.addReadStreamLazy(`${unique(cleanName(notebooks.get(nb) ?? 'Poznámky'))}.enex`, {}, (cb) => cb(null, Readable.from(enexFile(list, load))));
  } else {
    for (const n of notes) {
      const { note, files, tags } = await load(n.id);
      const base = unique(`${cleanName(notebooks.get(note.notebook_id) ?? 'Poznámky')}/${cleanName(note.title || 'Bez názvu').slice(0, 120)}`);
      const names = new Map<string, string>();
      for (const f of files) {
        const at = unique(`${base}.soubory/${cleanName(f.filename)}`);
        names.set(f.id, at.slice(at.indexOf('/') + 1));
        zip.addFile(blobPath(f.sha256), at, { compress: !/^(image|video|audio)\/|zip|pdf/.test(f.mime_type) });
        fileCount++;
      }
      const url = (id: string) => (names.has(id) ? names.get(id)!.split('/').map(encodeURIComponent).join('/') : `orcanote://file/${id}`);
      const mtime = new Date(note.updated_at);
      if (t.format === 'markdown') {
        const front = `---\ntitle: ${JSON.stringify(note.title)}\ncreated: ${note.created_at}\nupdated: ${note.updated_at}\ntags: ${JSON.stringify(tags)}\nid: ${note.id}\n${note.source_url ? `source: ${JSON.stringify(note.source_url)}\n` : ''}---\n\n`;
        zip.addBuffer(Buffer.from(front + toMarkdown(note.content_json, url)), `${base}.md`, { mtime });
      } else if (t.format === 'html') {
        zip.addBuffer(Buffer.from(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>${escapeHtml(note.title)}</title></head><body><h1>${escapeHtml(note.title)}</h1>${toHtml(note.content_json, { fileUrl: url })}</body></html>`), `${base}.html`, { mtime });
      } else zip.addBuffer(Buffer.from(JSON.stringify({ ...note, tags, files: files.map((f) => ({ ...f, path: names.get(f.id) })) }, null, 2)), `${base}.json`, { mtime });
    }
  }
  zip.end();
  await done;
  return { path, result: { notes: notes.length, files: fileCount } };
}
