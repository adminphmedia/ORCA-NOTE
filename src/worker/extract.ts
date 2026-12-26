import { execFile } from 'node:child_process';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import yauzl from 'yauzl';
import { config } from '../config.ts';
import { fromHtml, toPlaintext } from '../lib/richtext.ts';
import { tmpDir } from '../storage.ts';

const exec = promisify(execFile);
const MAX_TEXT = 5_000_000;
sharp.cache(false);

export interface Extracted { text: string | null; source: 'extracted' | 'ocr' | null; pages: number | null }

const run = (cmd: string, args: string[], timeoutMs: number) =>
  exec('nice', ['-n', '10', cmd, ...args], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: tmpDir(), TMPDIR: tmpDir(), LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '2' } });

const tidy = (t: string) => t.replaceAll('\u0000', '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);

async function pdfPages(path: string): Promise<string[]> {
  const { stdout } = await run('pdftotext', ['-enc', 'UTF-8', '-layout', path, '-'], 120_000);
  const pages = stdout.split('\f');
  if (pages.at(-1)!.trim() === '') pages.pop();
  return pages;
}

async function pdf(path: string, dir: string): Promise<Extracted> {
  const pages = await pdfPages(path);
  const { stdout: info } = await run('pdfinfo', [path], 30_000);
  const count = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1] ?? pages.length);
  const scanned = pages.length === 0 || pages.some((p) => p.replace(/\s/g, '').length < 20);
  if (!scanned) return { text: tidy(pages.join('\n\n')), source: 'extracted', pages: count };
  const out = join(dir, 'ocr.pdf');
  try {
    // --skip-text keeps pages that already carry text and recognises only the scanned ones.
    await run('ocrmypdf', ['--skip-text', '--rotate-pages', '--deskew', '--optimize', '0', '--output-type', 'pdf', '--jobs', '2', '--tesseract-timeout', '180', '-l', config.ocrLanguages, path, out], 60 * 60_000);
    return { text: tidy((await pdfPages(out)).join('\n\n')), source: 'ocr', pages: count };
  } catch (err) {
    if (pages.some((p) => p.trim())) return { text: tidy(pages.join('\n\n')), source: 'extracted', pages: count };
    throw err;
  }
}

async function image(path: string, dir: string, mime: string): Promise<Extracted> {
  let source = path;
  if (/hei[cf]/.test(mime)) {
    source = join(dir, 'in.png');
    await run('heif-convert', [path, source], 60_000);
  }
  const png = join(dir, 'ocr.png');
  await sharp(source, { limitInputPixels: 200_000_000 }).rotate().resize({ width: 4000, height: 4000, fit: 'inside', withoutEnlargement: true }).grayscale().normalise().png({ compressionLevel: 1 }).toFile(png);
  const { stdout } = await run('tesseract', [png, '-', '-l', config.ocrLanguages, '--psm', '3'], 180_000);
  const text = tidy(stdout);
  return { text: text || null, source: text ? 'ocr' : null, pages: null };
}

const xmlText = (xml: string, block: RegExp) =>
  xml.replace(block, '\n').replace(/<(w:tab|text:tab)\b[^>]*\/>/g, '\t').replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff))).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');

/** Reads selected XML parts of an office document; sizes are capped against zip bombs. */
function zipParts(path: string, want: RegExp): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const parts = new Map<string, string>();
      let total = 0;
      zip.on('error', reject);
      zip.on('end', () => resolve(parts));
      zip.on('entry', (e: yauzl.Entry) => {
        if (!want.test(e.fileName) || e.uncompressedSize + total > 100_000_000) return zip.readEntry();
        total += e.uncompressedSize;
        zip.openReadStream(e, (err2, stream) => {
          if (err2 || !stream) return reject(err2);
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => { parts.set(e.fileName, Buffer.concat(chunks).toString('utf8')); zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

async function office(path: string): Promise<Extracted> {
  const parts = await zipParts(path, /^(word\/(document|header\d*|footer\d*|footnotes)\.xml|xl\/sharedStrings\.xml|ppt\/slides\/slide\d+\.xml|content\.xml)$/);
  const names = [...parts.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const text = tidy(names.map((n) => xmlText(parts.get(n)!, /<\/(w:p|a:p|si|text:p|text:h|table:table-row)>/g)).join('\n\n'));
  return { text: text || null, source: text ? 'extracted' : null, pages: null };
}

export async function extract(path: string, mime: string): Promise<Extracted> {
  const dir = await mkdtemp(join(tmpDir(), 'x-'));
  try {
    if (mime === 'application/pdf') return await pdf(path, dir);
    if (mime.startsWith('image/')) return await image(path, dir, mime);
    if (/openxmlformats|vnd\.oasis/.test(mime)) return await office(path);
    if (mime.startsWith('text/') || /json|xml/.test(mime)) {
      const fh = await open(path);
      try {
        const buf = Buffer.alloc(MAX_TEXT);
        const { bytesRead } = await fh.read(buf, 0, MAX_TEXT, 0);
        let text: string;
        try { text = new TextDecoder('utf-8', { fatal: bytesRead < MAX_TEXT }).decode(buf.subarray(0, bytesRead)); } catch { text = new TextDecoder('windows-1250').decode(buf.subarray(0, bytesRead)); }
        return { text: tidy(mime === 'text/html' ? toPlaintext(fromHtml(text)) : text) || null, source: 'extracted', pages: null };
      } finally { await fh.close(); }
    }
    return { text: null, source: null, pages: null };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function thumbnail(path: string, mime: string): Promise<Buffer | undefined> {
  const dir = await mkdtemp(join(tmpDir(), 't-'));
  try {
    let source = path;
    if (mime === 'application/pdf') {
      await run('pdftoppm', ['-png', '-r', '80', '-f', '1', '-singlefile', path, join(dir, 'p')], 60_000);
      source = join(dir, 'p.png');
    } else if (/hei[cf]/.test(mime)) {
      source = join(dir, 'p.png');
      await run('heif-convert', [path, source], 60_000);
    } else if (!/^image\/(png|jpeg|gif|webp|tiff)/.test(mime)) return undefined;
    return await sharp(await readFile(source), { limitInputPixels: 200_000_000 }).rotate().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
