import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import type { Fetch } from './engine.ts';

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json' };
const POLICY = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const LINK = /[\w./-]*[\w-]\.(?:js|css|svg|png|webp|ico|woff2|wasm|json)\b/g;

/**
 * The screens come from the user's own server and are kept here, so they always match its version
 * and open without a connection. Files with a hash in the name never change, `index.html` is replaced last.
 */
export class Screens {
  private readonly dir: string;
  constructor(dir: string) { this.dir = join(dir, 'ui'); }
  get ready(): boolean { return existsSync(join(this.dir, 'index.html')); }

  /** Downloads the current screens. Returns true when they differ from the stored ones. */
  async update(server: string, fetch: Fetch): Promise<boolean> {
    const load = async (path: string): Promise<Buffer | undefined> => {
      const res = await fetch(server + path, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(60_000) });
      const type = res.headers.get('content-type') ?? '';
      if (res.status === 404) return undefined;
      // An unknown address answers with the page itself.
      if (!res.ok || (path !== '/' && type.includes('text/html'))) throw new Error(`Obrazovky se nepodařilo stáhnout (${res.status}).`);
      return Buffer.from(await res.arrayBuffer());
    };
    const index = await load('/');
    if (!index?.includes('id="root"')) throw new Error('Server neposlal obrazovky ORCA NOTE.');
    const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    if (this.ready && hash(readFileSync(join(this.dir, 'index.html'))) === hash(index)) return false;
    const fresh = new Map<string, Buffer>();
    const seen = new Set<string>();
    const queue: string[] = [];
    const scan = (from: string, text: string) => {
      for (const [found] of text.matchAll(LINK)) {
        // Vite writes chunk names relative to the file or as "assets/…" from the root.
        const path = new URL(found.startsWith('assets/') ? `/${found}` : found, `http://x${from}`).pathname;
        if (/^\/(assets|fonts)\/[^/]+$|^\/[^/]+$/.test(path) && !seen.has(path)) { seen.add(path); queue.push(path); }
      }
    };
    scan('/', index.toString());
    const worker = async () => {
      for (let path = queue.pop(); path; path = queue.pop()) {
        const old = join(this.dir, path);
        const body = path.startsWith('/assets/') && existsSync(old) ? readFileSync(old) : await load(path);
        if (!body) continue;
        fresh.set(path, body);
        if (/\.(js|css)$/.test(path)) scan(path, body.toString());
      }
    };
    while (queue.length) await Promise.all([worker(), worker(), worker(), worker()]);
    for (const [path, body] of [...fresh, ['/index.html', index] as const]) {
      const file = join(this.dir, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.novy`, body);
      renameSync(`${file}.novy`, file);
    }
    return true;
  }

  serve(pathname: string): Response {
    let path = normalize(decodeURIComponent(pathname)).replaceAll('\\', '/');
    if (path.includes('..') || !/\.\w{1,8}$/.test(path)) path = '/index.html';
    const file = join(this.dir, path);
    const headers = { 'content-security-policy': POLICY, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
    if (!existsSync(file)) return new Response('', { status: 404, headers });
    return new Response(readFileSync(file) as BodyInit, { headers: { ...headers, 'content-type': MIME[extname(file)] ?? 'application/octet-stream' } });
  }
}
