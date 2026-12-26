import type { FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { json, sql, type Row, type Tx } from './db.ts';
import { ApiError } from './errors.ts';
import { audit, createObject, journal, lockObject, EDIT, publicType, reindex, type Actor } from './objects.ts';
import { blobPath, type Stored } from './storage.ts';

const TYPES: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', svg: 'image/svg+xml',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json', xml: 'application/xml', rtf: 'application/rtf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint', odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', zip: 'application/zip', enex: 'application/xml',
};

export function mimeFor(filename: string, declared?: string): string {
  const byName = TYPES[extname(filename).slice(1).toLowerCase()];
  if (byName) return byName;
  return declared && /^[\w.+-]+\/[\w.+-]+$/.test(declared) ? declared.toLowerCase() : 'application/octet-stream';
}

export const cleanName = (name: string) => name.normalize('NFC').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 250) || 'soubor';

const canExtract = (mime: string) =>
  /^(image\/(png|jpeg|gif|webp|tiff|bmp|heic|heif)|text\/|application\/(pdf|json|xml|rtf|vnd\.openxmlformats|vnd\.oasis))/.test(mime);

export interface NewFile { id?: string | undefined; filename: string; mime_type: string; title?: string | undefined; parent_id?: string | undefined; notebook_id?: string | undefined; workspace_id?: string | undefined; tag_ids?: string[] | undefined; created_at?: string | undefined }

export async function enqueue(tx: { run: Tx['run'] }, kind: string, payload: Row, opts: { dedupe?: string; maxAttempts?: number } = {}): Promise<void> {
  await tx.run(sql`insert into jobs (kind, payload, dedupe_key, max_attempts) values (${kind}, ${json(payload)}::jsonb, ${opts.dedupe ?? null}, ${opts.maxAttempts ?? 5}) on conflict do nothing`);
  await tx.run(sql`select pg_notify('orca_jobs', '')`);
}

async function insertVersion(tx: Tx, actor: Actor, id: string, version: number, input: { filename: string; mime_type: string }, stored: Stored): Promise<void> {
  await tx.run(sql`insert into files (object_id, version, sha256, filename, mime_type, size, text_status, created_by)
    values (${id}, ${version}, ${stored.sha256}, ${input.filename}, ${input.mime_type}, ${stored.size}, ${canExtract(input.mime_type) ? 'pending' : 'none'}, ${actor.userId})`);
  if (canExtract(input.mime_type)) await enqueue(tx, 'process_file', { object_id: id, version }, { maxAttempts: 3 });
}

export async function createFile(tx: Tx, actor: Actor, input: NewFile, stored: Stored, trusted = false): Promise<string> {
  const filename = cleanName(input.filename);
  const o = await createObject(tx, actor, { id: input.id, object_type: 'file', title: input.title ?? filename, parent_id: input.parent_id, notebook_id: input.notebook_id, workspace_id: input.workspace_id, tag_ids: input.tag_ids, created_at: input.created_at, updated_at: input.created_at }, { trusted });
  await insertVersion(tx, actor, o.id, 1, { filename, mime_type: input.mime_type }, stored);
  await tx.run(sql`update objects set content_hash = ${`sha256:${stored.sha256}`} where id = ${o.id}`);
  return o.id;
}

export async function replaceFile(tx: Tx, actor: Actor, id: string, input: { filename: string; mime_type: string }, stored: Stored): Promise<void> {
  const o = await lockObject(tx, actor, id, EDIT, 'file');
  const last = (await tx.one(sql`select version, sha256 from files where object_id = ${id} and current`))!;
  if (last.sha256 === stored.sha256) return;
  await tx.run(sql`update files set current = false where object_id = ${id}`);
  await insertVersion(tx, actor, id, last.version + 1, { filename: cleanName(input.filename), mime_type: input.mime_type }, stored);
  const r = (await tx.one(sql`update objects set content_hash = ${`sha256:${stored.sha256}`}, revision = revision + 1, content_revision = revision + 1, updated_at = now(), updated_by = ${actor.userId} where id = ${id} returning *`))!;
  await reindex(tx, r, '');
  journal(tx, actor.userId, { event: 'document.updated', objectId: id, objectType: 'file', workspaceId: o.workspace_id, revision: r.revision, aspects: ['content'] });
  await audit(tx, actor, 'file.replaced', id, { type: publicType('file'), version: last.version + 1 });
}

const INLINE = /^(image\/(png|jpeg|gif|webp|bmp)|application\/pdf|audio\/|video\/|text\/plain)/;

/** Sends a stored file with range support. Types that can run code are always downloaded, never displayed. */
export function sendBlob(req: FastifyRequest, reply: FastifyReply, f: { sha256: string; size: number; filename: string; mime_type: string }, wantInline: boolean): FastifyReply {
  const inline = wantInline && INLINE.test(f.mime_type);
  reply
    .header('content-type', f.mime_type.startsWith('text/') ? 'text/plain; charset=utf-8' : inline ? f.mime_type : /^[\w.+-]+\/[\w.+-]+$/.test(f.mime_type) && f.mime_type !== 'image/svg+xml' ? f.mime_type : 'application/octet-stream')
    .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`)
    .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; sandbox")
    .header('cache-control', 'private, max-age=3600')
    .header('etag', `"${f.sha256}"`)
    .header('accept-ranges', 'bytes');
  if (req.headers['if-none-match'] === `"${f.sha256}"`) return reply.code(304).send();
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, f.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), f.size - 1) : f.size - 1;
    if (start > end || start >= f.size) {
      reply.header('content-range', `bytes */${f.size}`);
      throw new ApiError(416, 'range_not_satisfiable', 'Požadovaná část souboru neexistuje.');
    }
    return reply.code(206).header('content-range', `bytes ${start}-${end}/${f.size}`).header('content-length', end - start + 1).send(createReadStream(blobPath(f.sha256), { start, end }));
  }
  return reply.header('content-length', f.size).send(createReadStream(blobPath(f.sha256)));
}
