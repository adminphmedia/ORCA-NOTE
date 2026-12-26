import { beforeAll, expect, it } from 'vitest';

process.env.APP_KEY ??= 'k'.repeat(40);
process.env.DATABASE_URL ??= 'postgres://localhost/none';
let rt: typeof import('../src/lib/richtext.ts');
let tx: typeof import('../src/lib/text.ts');
let cr: typeof import('../src/lib/crypto.ts');
beforeAll(async () => {
  rt = await import('../src/lib/richtext.ts');
  tx = await import('../src/lib/text.ts');
  cr = await import('../src/lib/crypto.ts');
});

it('TOTP odpovídá testovacím vektorům RFC 6238', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  expect(cr.totpAt(secret, Math.floor(59 / 30))).toBe('287082');
  expect(cr.totpAt(secret, Math.floor(1111111109 / 30))).toBe('081804');
  expect(cr.totpAt(secret, Math.floor(20000000000 / 30))).toBe('353130');
});

it('šifrování odmítne změněná data', () => {
  const e = cr.encrypt('tajné');
  expect(cr.decrypt(e)).toBe('tajné');
  const b = Buffer.from(e.slice(3), 'base64url');
  b[b.length - 1]! ^= 1;
  expect(() => cr.decrypt(`v1.${b.toString('base64url')}`)).toThrow();
});

it('kmen slova spojí běžné pády', () => {
  for (const group of [['kniha', 'knihy', 'knize', 'knihou', 'knihami'], ['faktura', 'faktury', 'fakturou', 'fakturami'], ['smlouva', 'smlouvy', 'smlouvou'], ['server', 'serveru', 'servery', 'serverech']]) {
    expect(new Set(group.map((w) => tx.stem(tx.normalize(w)))).size, group.join()).toBe(1);
  }
});

it('převede ENML na dokument a zpět na Markdown', () => {
  const enml = `<?xml version="1.0"?><!DOCTYPE en-note SYSTEM "x"><en-note><div>Ahoj <b>světe</b></div><div><en-todo checked="true"/>Hotovo</div><div><en-todo/>Zbývá</div><ul><li><div>jedna</div></li><ul><li><div>vnořená</div></li></ul></ul><table><tr><td>A|B</td><td>C</td></tr></table><en-media type="image/png" hash="abc"/><div>po obrázku</div><a href="evernote:///view/1/s1/x/x/">Jiná</a></en-note>`;
  const d = rt.fromHtml(enml, { media: (h) => (h === 'abc' ? { file_id: '11111111-1111-4111-8111-111111111111', filename: 'a.png', mime_type: 'image/png' } : undefined) });
  expect(rt.toMarkdown(d)).toBe('Ahoj **světe**\n\n- [x] Hotovo\n- [ ] Zbývá\n\n- jedna\n  - vnořená\n\n| A\\|B | C |\n| --- | --- |\n\n![a.png](orcanote://file/11111111-1111-4111-8111-111111111111)\n\npo obrázku\n\n[Jiná](orcanote://note/null)');
  expect(rt.references(d)).toMatchObject({ todos: 2, openTodos: 1 });
});

it('nebezpečné odkazy a skripty neprojdou', () => {
  const d = rt.fromHtml('<p onclick="x">a<script>alert(1)</script><a href="java&#10;script:alert(1)">b</a></p><img src="data:text/html,x">');
  expect(JSON.stringify(d)).not.toMatch(/script|alert|data:/);
  const s = rt.sanitizeDoc({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '<img onerror=x>', marks: [{ type: 'link', attrs: { href: 'javascript:x' } }] }] }, { type: 'image', attrs: { src: 'javascript:x' } }] });
  const html = rt.toHtml(s, { fileUrl: () => undefined });
  expect(html).toBe('<p>&lt;img onerror=x&gt;</p>');
  expect(rt.toHtml(rt.sanitizeDoc({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'textStyle', attrs: { color: 'red;background:url(//evil)' } }] }] }] }), { fileUrl: () => undefined })).toBe('<p>x</p>');
});

it('opakování úkolu drží konec měsíce a přeskočí zameškané termíny', async () => {
  const { nextDue } = await import('../src/routes/content.ts');
  expect(nextDue('2026-01-31T09:00:00.000Z', 'FREQ=MONTHLY', new Date('2026-02-01T00:00:00Z'))).toBe('2026-02-28T09:00:00.000Z');
  expect(nextDue('2026-01-01T09:00:00.000Z', 'FREQ=WEEKLY;INTERVAL=2', new Date('2026-02-01T00:00:00Z'))).toBe('2026-02-12T09:00:00.000Z');
});

it('spočítá název souboru žurnálu PostgreSQL', async () => {
  const { walName } = await import('../src/worker/backup.ts');
  expect(walName(1, '1A/2B000028')).toBe('000000010000001A0000002B');
});
