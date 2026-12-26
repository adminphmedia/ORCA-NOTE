import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.ts';
import { sql, type Db } from './db.ts';

/**
 * Content-addressed store: every file lives once under its SHA-256 and is never changed.
 * Backups can therefore copy the directory while the server runs.
 */
const root = () => join(config.dataDir, 'blobs');
export const tmpDir = () => join(config.dataDir, 'tmp');
export const blobPath = (sha: string) => {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Neplatný otisk souboru');
  return join(root(), sha.slice(0, 2), sha.slice(2, 4), sha);
};

export async function prepareStorage(): Promise<void> {
  await mkdir(root(), { recursive: true });
  await mkdir(tmpDir(), { recursive: true });
}

export interface Stored { sha256: string; size: number }

export async function sync(path: string): Promise<void> {
  const fh = await open(path, 'r');
  try { await fh.sync(); } finally { await fh.close(); }
}

/** Moves a finished temporary file into the store and records it. The file is on disk before the row commits. */
export async function adopt(db: Db, path: string, known?: Stored): Promise<Stored> {
  let stored = known;
  if (!stored) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    stored = { sha256: hash.digest('hex'), size };
  }
  // The row lock comes first: the cleaner removes a file while holding the same row.
  await db.run(sql`insert into blobs (sha256, size) values (${stored.sha256}, ${stored.size}) on conflict (sha256) do update set unreferenced_since = null`);
  const target = blobPath(stored.sha256);
  if (await stat(target).then((s) => s.size === stored.size, () => false)) await rm(path, { force: true });
  else {
    await mkdir(join(target, '..'), { recursive: true });
    await sync(path);
    await rename(path, target);
    await sync(join(target, '..'));
  }
  return stored;
}

/** Streams to a temporary file while hashing. The caller adopts or removes it. */
export async function receive(stream: Readable): Promise<Stored & { path: string }> {
  const path = join(tmpDir(), randomUUID());
  const hash = createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(stream, meter, createWriteStream(path, { mode: 0o640 }));
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  }
  return { path, size, sha256: hash.digest('hex') };
}
