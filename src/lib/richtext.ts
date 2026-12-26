import { parseFragment, type DefaultTreeAdapterTypes as P5 } from 'parse5';
import { invalid } from '../errors.ts';

export interface Mark { type: string; attrs?: Record<string, any> }
export interface Node { type: string; attrs?: Record<string, any>; content?: Node[]; marks?: Mark[]; text?: string }

export const emptyDoc = (): Node => ({ type: 'doc', content: [{ type: 'paragraph' }] });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function safeUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  const clean = url.replace(/[\u0000-\u0020\u007f]/g, '');
  return /^(https?:|mailto:|tel:)/i.test(clean) ? clean : undefined;
}
/** Colours come from clients and end up in HTML; anything else than a plain colour is dropped. */
const safeColor = (c: unknown) =>
  typeof c === 'string' && /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\)|var\(--[\w-]+\))$/i.test(c) ? c : undefined;

/** Checks the shape of a TipTap document and drops dangerous links. Unknown node types are kept. */
export function sanitizeDoc(input: unknown): Node {
  let nodes = 0;
  const visit = (n: any, depth: number): Node => {
    if (!n || typeof n !== 'object' || typeof n.type !== 'string' || !/^[\w-]{1,40}$/.test(n.type)) throw invalid('Obsah poznámky nemá platný formát.');
    if (depth > 100 || ++nodes > 200_000) throw invalid('Obsah poznámky je příliš složitý.');
    const out: Node = { type: n.type };
    if (n.attrs && typeof n.attrs === 'object' && !Array.isArray(n.attrs)) {
      const attrs: Record<string, any> = { ...n.attrs };
      for (const key of ['src', 'href', 'url']) {
        if (attrs[key] != null) attrs[key] = safeUrl(attrs[key]) ?? null;
      }
      out.attrs = attrs;
    }
    if (n.type === 'text') {
      if (typeof n.text !== 'string' || !n.text) throw invalid('Obsah poznámky nemá platný formát.');
      out.text = n.text.replaceAll('\u0000', '');
    }
    if (Array.isArray(n.marks)) {
      out.marks = n.marks
        .filter((m: any) => m && typeof m.type === 'string' && (m.type !== 'link' || safeUrl(m.attrs?.href)))
        .map((m: any) => (m.attrs ? { type: m.type, attrs: m.type === 'link' ? { ...m.attrs, href: safeUrl(m.attrs.href) } : m.attrs } : { type: m.type }));
    }
    if (Array.isArray(n.content)) out.content = n.content.map((c: any) => visit(c, depth + 1));
    return out;
  };
  const doc = visit(input, 0);
  if (doc.type !== 'doc') throw invalid('Obsah poznámky musí být dokument TipTap.');
  return doc;
}

export function walk(node: Node, fn: (n: Node) => void): void {
  fn(node);
  node.content?.forEach((c) => walk(c, fn));
}

export function references(doc: Node): { noteIds: string[]; fileIds: string[]; openTodos: number; todos: number } {
  const noteIds = new Set<string>();
  const fileIds = new Set<string>();
  let openTodos = 0;
  let todos = 0;
  walk(doc, (n) => {
    if (UUID.test(n.attrs?.note_id ?? '')) noteIds.add(n.attrs!.note_id.toLowerCase());
    if (UUID.test(n.attrs?.file_id ?? '')) fileIds.add(n.attrs!.file_id.toLowerCase());
    if (n.type === 'taskItem') {
      todos++;
      if (!n.attrs?.checked) openTodos++;
    }
  });
  return { noteIds: [...noteIds], fileIds: [...fileIds], openTodos, todos };
}

/** Rewrites file or note references, used when notes are copied or imported. */
export function remap(doc: Node, map: Map<string, string>): Node {
  const out = structuredClone(doc);
  walk(out, (n) => {
    for (const key of ['file_id', 'note_id']) {
      const to = n.attrs?.[key] && map.get(n.attrs[key]);
      if (to) n.attrs![key] = to;
    }
  });
  return out;
}

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'taskItem', 'blockquote', 'codeBlock', 'tableRow', 'detailsSummary', 'image', 'fileAttachment', 'horizontalRule', 'embed']);

export function toPlaintext(doc: Node): string {
  let out = '';
  const visit = (n: Node) => {
    if (n.type === 'text') out += n.text;
    else if (n.type === 'hardBreak') out += '\n';
    else if (n.type === 'noteLink') out += n.attrs?.label ?? '';
    else if (n.type === 'image') out += [n.attrs?.alt, n.attrs?.title].filter(Boolean).join(' ');
    else if (n.type === 'fileAttachment') out += n.attrs?.filename ?? '';
    else if (n.type === 'embed') out += n.attrs?.url ?? '';
    else if (n.type === 'encryptedBlock') out += '[zašifrovaný text]\n';
    n.content?.forEach((c, i) => {
      if (i && (c.type === 'tableCell' || c.type === 'tableHeader')) out = `${out.trimEnd()}\t`;
      visit(c);
    });
    if (BLOCKS.has(n.type) && !out.endsWith('\n')) out += '\n';
  };
  visit(doc);
  return out.trim();
}

const mdEscape = (s: string) => s.replace(/([\\`*_[\]<>])/g, '\\$1').replace(/^(\s*)([#+-]|\d+\.)(\s)/gm, '$1\\$2$3');

export function toMarkdown(doc: Node, fileUrl: (id: string) => string = (id) => `orcanote://file/${id}`): string {
  const inline = (nodes: Node[] = []): string =>
    nodes
      .map((n) => {
        if (n.type === 'hardBreak') return '  \n';
        if (n.type === 'noteLink') return `[${mdEscape(n.attrs?.label ?? '')}](orcanote://note/${n.attrs?.note_id})`;
        if (n.type !== 'text') return block(n);
        const marks = new Map((n.marks ?? []).map((m) => [m.type, m]));
        if (marks.has('code')) return `\`${n.text}\``;
        // Emphasis markers must touch the text, so outer spaces stay outside.
        const [, lead, core, tail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(n.text!)!;
        if (!core) return n.text!;
        let t = mdEscape(core);
        if (marks.has('bold')) t = `**${t}**`;
        if (marks.has('italic')) t = `*${t}*`;
        if (marks.has('strike')) t = `~~${t}~~`;
        const link = marks.get('link');
        if (link) t = `[${t}](${String(link.attrs?.href).replace(/[()\s]/g, encodeURIComponent)})`;
        return lead + t + tail;
      })
      .join('');
  const indent = (s: string, by: string) => s.split('\n').map((l, i) => (i && l ? by + l : l)).join('\n');
  const blocks = (nodes: Node[] = [], sep = '\n\n') => nodes.map(block).filter(Boolean).join(sep);
  const cell = (n: Node) => blocks(n.content, ' ').replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|');
  const block = (n: Node): string => {
    switch (n.type) {
      case 'paragraph': return inline(n.content);
      case 'heading': return `${'#'.repeat(Math.min(6, Math.max(1, n.attrs?.level ?? 1)))} ${inline(n.content)}`;
      case 'bulletList': return (n.content ?? []).map((i) => `- ${indent(blocks(i.content, '\n'), '  ')}`).join('\n');
      case 'orderedList': return (n.content ?? []).map((i, k) => `${(n.attrs?.start ?? 1) + k}. ${indent(blocks(i.content, '\n'), '   ')}`).join('\n');
      case 'taskList': return (n.content ?? []).map((i) => `- [${i.attrs?.checked ? 'x' : ' '}] ${indent(blocks(i.content, '\n'), '  ')}`).join('\n');
      case 'blockquote': return blocks(n.content).split('\n').map((l) => `> ${l}`).join('\n');
      case 'codeBlock': {
        const code = (n.content ?? []).map((c) => c.text ?? '').join('');
        const fence = code.includes('```') ? '````' : '```';
        return `${fence}${/^[\w+-]*$/.test(n.attrs?.language ?? '') ? (n.attrs?.language ?? '') : ''}\n${code}\n${fence}`;
      }
      case 'horizontalRule': return '---';
      case 'image': return `![${mdEscape(n.attrs?.alt ?? '')}](${n.attrs?.file_id ? fileUrl(n.attrs.file_id) : (n.attrs?.src ?? '')})`;
      case 'fileAttachment': return `[${mdEscape(n.attrs?.filename ?? 'soubor')}](${fileUrl(n.attrs?.file_id)})`;
      case 'embed': return n.attrs?.url ? `<${n.attrs.url}>` : '';
      case 'encryptedBlock': return '*[zašifrovaný text]*';
      case 'table': {
        const rows = (n.content ?? []).map((r) => (r.content ?? []).flatMap((c) => [cell(c), ...Array(Math.max(0, (c.attrs?.colspan ?? 1) - 1)).fill('')]));
        const width = Math.max(1, ...rows.map((r) => r.length));
        const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
        const [head = [], ...body] = rows;
        return [line(head), `|${' --- |'.repeat(width)}`, ...body.map(line)].join('\n');
      }
      case 'text': return inline([n]);
      default: return n.content?.some((c) => c.type === 'text') ? inline(n.content) : blocks(n.content);
    }
  };
  return blocks(doc.content).trim();
}

export const escapeHtml = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface HtmlOptions {
  fileUrl: (id: string) => string | undefined;
  noteUrl?: (id: string) => string | undefined;
  /** Replaces the default output of a node, used by the ENEX export. */
  override?: (n: Node, children: () => string) => string | undefined;
}

export function toHtml(doc: Node, opts: HtmlOptions): string {
  const kids = (n: Node) => (n.content ?? []).map(render).join('');
  const span = (n: Node) => {
    const cs = Number(n.attrs?.colspan);
    const rs = Number(n.attrs?.rowspan);
    return `${cs > 1 ? ` colspan="${cs}"` : ''}${rs > 1 ? ` rowspan="${rs}"` : ''}`;
  };
  const render = (n: Node): string => {
    const custom = opts.override?.(n, () => kids(n));
    if (custom !== undefined) return custom;
    switch (n.type) {
      case 'text':
        return (n.marks ?? []).reduce((t, m) => {
          switch (m.type) {
            case 'bold': return `<strong>${t}</strong>`;
            case 'italic': return `<em>${t}</em>`;
            case 'underline': return `<u>${t}</u>`;
            case 'strike': return `<s>${t}</s>`;
            case 'code': return `<code>${t}</code>`;
            case 'superscript': return `<sup>${t}</sup>`;
            case 'subscript': return `<sub>${t}</sub>`;
            case 'highlight': return `<mark${safeColor(m.attrs?.color) ? ` style="background-color:${safeColor(m.attrs?.color)}"` : ''}>${t}</mark>`;
            case 'textStyle': return safeColor(m.attrs?.color) ? `<span style="color:${safeColor(m.attrs?.color)}">${t}</span>` : t;
            case 'link': return `<a href="${escapeHtml(safeUrl(m.attrs?.href) ?? '')}" rel="noopener noreferrer nofollow">${t}</a>`;
            default: return t;
          }
        }, escapeHtml(n.text));
      case 'doc': return kids(n);
      case 'paragraph': return `<p>${kids(n)}</p>`;
      case 'heading': { const l = Math.min(6, Math.max(1, Number(n.attrs?.level) || 1)); return `<h${l}>${kids(n)}</h${l}>`; }
      case 'bulletList': return `<ul>${kids(n)}</ul>`;
      case 'orderedList': return `<ol${Number(n.attrs?.start) > 1 ? ` start="${Number(n.attrs?.start)}"` : ''}>${kids(n)}</ol>`;
      case 'listItem': return `<li>${kids(n)}</li>`;
      case 'taskList': return `<ul data-type="taskList">${kids(n)}</ul>`;
      case 'taskItem': return `<li data-type="taskItem" data-checked="${!!n.attrs?.checked}"><input type="checkbox" disabled${n.attrs?.checked ? ' checked' : ''}/><div>${kids(n)}</div></li>`;
      case 'blockquote': return `<blockquote>${kids(n)}</blockquote>`;
      case 'codeBlock': return `<pre><code>${kids(n)}</code></pre>`;
      case 'horizontalRule': return '<hr/>';
      case 'hardBreak': return '<br/>';
      case 'image': { const src = n.attrs?.file_id ? opts.fileUrl(n.attrs.file_id) : safeUrl(n.attrs?.src); return src ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(n.attrs?.alt)}"/>` : ''; }
      case 'fileAttachment': { const href = opts.fileUrl(n.attrs?.file_id); return `<p>${href ? `<a href="${escapeHtml(href)}" download>${escapeHtml(n.attrs?.filename)}</a>` : escapeHtml(n.attrs?.filename)}</p>`; }
      case 'noteLink': { const href = opts.noteUrl?.(n.attrs?.note_id); return href ? `<a href="${escapeHtml(href)}">${escapeHtml(n.attrs?.label)}</a>` : escapeHtml(n.attrs?.label); }
      case 'embed': return n.attrs?.url ? `<p><a href="${escapeHtml(n.attrs.url)}" rel="noopener noreferrer nofollow">${escapeHtml(n.attrs.url)}</a></p>` : '';
      case 'encryptedBlock': return '<p><em>[zašifrovaný text]</em></p>';
      case 'table': return `<table><tbody>${kids(n)}</tbody></table>`;
      case 'tableRow': return `<tr>${kids(n)}</tr>`;
      case 'tableCell': return `<td${span(n)}>${kids(n)}</td>`;
      case 'tableHeader': return `<th${span(n)}>${kids(n)}</th>`;
      case 'details': return `<details open>${kids(n)}</details>`;
      case 'detailsSummary': return `<summary>${kids(n)}</summary>`;
      default: return kids(n);
    }
  };
  return render(doc);
}

// --- HTML / ENML -> TipTap ---

const MARK_TAGS: Record<string, string> = { b: 'bold', strong: 'bold', i: 'italic', em: 'italic', u: 'underline', s: 'strike', strike: 'strike', del: 'strike', code: 'code', mark: 'highlight', sup: 'superscript', sub: 'subscript' };
const SKIP = new Set(['script', 'style', 'head', 'title', 'meta', 'link', 'iframe', 'object', 'noscript', 'svg', 'template', 'button', 'select', 'textarea']);

export interface FromHtmlOptions {
  /** Resolves <en-media hash> to an imported file. */
  media?: (hash: string) => { file_id: string; filename: string; mime_type: string } | undefined;
  onNoteLink?: (label: string) => void;
}

/** Converts untrusted HTML (web clipper, e-mail) or Evernote ENML to a TipTap document. */
export function fromHtml(html: string, opts: FromHtmlOptions = {}): Node {
  // ENML uses self-closing tags that HTML does not know; without this the rest of the note would nest inside them.
  const src = html
    .replace(/^[\s\S]*?<en-note\b[^>]*>/i, '').replace(/<\/en-note>[\s\S]*$/i, '')
    .replace(/<(en-media|en-todo)\b([^>]*?)\/>/gi, '<$1$2></$1>');
  const root = parseFragment(src);

  const attr = (el: P5.Element, name: string) => el.attrs.find((a) => a.name === name)?.value;
  const style = (el: P5.Element) => (attr(el, 'style') ?? '').toLowerCase();
  const isEl = (n: P5.ChildNode): n is P5.Element => 'tagName' in n;

  /** Collects blocks; inline nodes gather into an implicit paragraph until a block starts. */
  class Builder {
    blocks: Node[] = [];
    inline: Node[] = [];
    todo: boolean | undefined;
    text(t: string, marks: Mark[]) {
      let v = t.replace(/[\s\u00a0]+/g, ' ');
      if (!this.inline.length || this.inline.at(-1)!.type === 'hardBreak') v = v.trimStart();
      if (v) this.inline.push({ type: 'text', text: v, ...(marks.length ? { marks } : {}) });
    }
    flush(wrap: (content: Node[]) => Node = (content) => ({ type: 'paragraph', ...(content.length ? { content } : {}) })) {
      while (this.inline.at(-1)?.type === 'hardBreak') this.inline.pop();
      const last = this.inline.at(-1);
      if (last?.type === 'text' && !(last.text = last.text!.trimEnd())) this.inline.pop();
      if (this.inline.length || this.todo !== undefined) {
        const p = wrap(this.inline);
        if (this.todo === undefined) this.blocks.push(p);
        else {
          const item: Node = { type: 'taskItem', attrs: { checked: this.todo }, content: [p] };
          const prev = this.blocks.at(-1);
          if (prev?.type === 'taskList') prev.content!.push(item);
          else this.blocks.push({ type: 'taskList', content: [item] });
        }
      }
      this.inline = [];
      this.todo = undefined;
    }
    block(n: Node) {
      this.flush();
      this.blocks.push(n);
    }
  }

  const build = (nodes: P5.ChildNode[], marks: Mark[] = [], depth = 0): Node[] => {
    const b = new Builder();
    visitAll(b, nodes, marks, depth);
    b.flush();
    return b.blocks;
  };
  const orParagraph = (blocks: Node[]): Node[] => (blocks.length ? blocks : [{ type: 'paragraph' }]);
  const plain = (n: P5.ChildNode): string => ('value' in n ? n.value : isEl(n) ? (n.tagName === 'br' ? '\n' : n.childNodes.map(plain).join('') + (n.tagName === 'div' ? '\n' : '')) : '');
  const rowsOf = (el: P5.Element): P5.Element[] =>
    el.childNodes.filter(isEl).flatMap((c) => (c.tagName === 'tr' ? [c] : ['tbody', 'thead', 'tfoot'].includes(c.tagName) ? rowsOf(c) : []));

  const visitAll = (b: Builder, nodes: P5.ChildNode[], marks: Mark[], depth: number) => nodes.forEach((n) => visit(b, n, marks, depth));
  const visit = (b: Builder, n: P5.ChildNode, marks: Mark[], depth: number): void => {
    if (depth > 80) { b.text(plain(n), marks); return; }
    if (n.nodeName === '#text') { b.text((n as P5.TextNode).value, marks); return; }
    if (!isEl(n)) return;
    const tag = n.tagName;
    if (SKIP.has(tag)) return;
    const css = style(n);
    if (/display:\s*none/.test(css)) return;
    const next = depth + 1;
    const add = (m: Mark) => { if (!marks.some((x) => x.type === m.type)) marks = [...marks, m]; };
    if (MARK_TAGS[tag]) add({ type: MARK_TAGS[tag] });
    if (tag === 'span' || tag === 'font' || tag === 'div') {
      if (/font-weight:\s*(bold|[6-9]00)/.test(css)) add({ type: 'bold' });
      if (/font-style:\s*italic/.test(css)) add({ type: 'italic' });
      if (/text-decoration[^;]*underline/.test(css)) add({ type: 'underline' });
      if (/text-decoration[^;]*line-through/.test(css)) add({ type: 'strike' });
      if (/--en-highlight|background-color:\s*(rgb\(255,\s*250,\s*165|#fffaa5)/.test(css)) add({ type: 'highlight' });
    }
    switch (tag) {
      case 'br': b.inline.push({ type: 'hardBreak' }); return;
      case 'hr': b.block({ type: 'horizontalRule' }); return;
      case 'a': {
        const href = attr(n, 'href') ?? '';
        if (/^evernote:|^https:\/\/(www|share)\.evernote\.com\/shard/i.test(href)) {
          const label = plain(n).trim();
          opts.onNoteLink?.(label);
          b.inline.push({ type: 'noteLink', attrs: { note_id: null, label } });
          return;
        }
        if (safeUrl(href)) add({ type: 'link', attrs: { href: safeUrl(href) } });
        visitAll(b, n.childNodes, marks, next);
        return;
      }
      case 'img': {
        const s = safeUrl(attr(n, 'src'));
        if (s) b.block({ type: 'image', attrs: { src: s, alt: attr(n, 'alt') ?? '' } });
        return;
      }
      case 'en-media': {
        const f = opts.media?.((attr(n, 'hash') ?? '').toLowerCase());
        if (f) b.block(f.mime_type.startsWith('image/')
          ? { type: 'image', attrs: { file_id: f.file_id, alt: attr(n, 'alt') || f.filename } }
          : { type: 'fileAttachment', attrs: { file_id: f.file_id, filename: f.filename, mime_type: f.mime_type } });
        return;
      }
      case 'en-todo': b.flush(); b.todo = attr(n, 'checked') === 'true'; return;
      case 'en-crypt': b.block({ type: 'encryptedBlock', attrs: { cipher: attr(n, 'cipher') ?? 'AES', hint: attr(n, 'hint') ?? '', ciphertext: plain(n).trim(), format: 'evernote' } }); return;
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        b.flush();
        visitAll(b, n.childNodes, marks, next);
        b.flush((content) => ({ type: 'heading', attrs: { level: Number(tag[1]) }, content }));
        return;
      case 'pre': b.block({ type: 'codeBlock', attrs: { language: null }, ...(plain(n) ? { content: [{ type: 'text', text: plain(n).replace(/\n$/, '') || ' ' }] } : {}) }); return;
      case 'blockquote': b.block({ type: 'blockquote', content: orParagraph(build(n.childNodes, marks, next)) }); return;
      case 'ul': case 'ol': {
        const todo = /--en-todo:\s*true/.test(css) || attr(n, 'data-type') === 'taskList';
        const items: Node[] = [];
        for (const c of n.childNodes.filter(isEl)) {
          if (c.tagName === 'ul' || c.tagName === 'ol') { // nested list placed directly in a list, common in ENML
            const nested = build([c], marks, next);
            if (items.length) items.at(-1)!.content!.push(...nested);
            else items.push({ type: todo ? 'taskItem' : 'listItem', ...(todo ? { attrs: { checked: false } } : {}), content: [{ type: 'paragraph' }, ...nested] });
            continue;
          }
          let content = orParagraph(build(c.childNodes.filter((x) => !(todo && isEl(x) && x.tagName === 'input')), marks, next));
          if (content[0]!.type !== 'paragraph') content = [{ type: 'paragraph' }, ...content];
          items.push(todo
            ? { type: 'taskItem', attrs: { checked: /--en-checked:\s*true/.test(style(c)) || attr(c, 'data-checked') === 'true' }, content }
            : { type: 'listItem', content });
        }
        if (items.length) b.block({ type: todo ? 'taskList' : tag === 'ul' ? 'bulletList' : 'orderedList', content: items });
        return;
      }
      case 'table': {
        const rows = rowsOf(n).map((r): Node => ({
          type: 'tableRow',
          content: r.childNodes.filter(isEl).filter((c) => c.tagName === 'td' || c.tagName === 'th').map((c): Node => ({
            type: c.tagName === 'th' ? 'tableHeader' : 'tableCell',
            attrs: { colspan: Math.min(100, Number(attr(c, 'colspan')) || 1), rowspan: Math.min(1000, Number(attr(c, 'rowspan')) || 1) },
            content: orParagraph(build(c.childNodes, marks, next)),
          })),
        })).filter((r) => r.content!.length);
        if (rows.length) b.block({ type: 'table', content: rows });
        return;
      }
      case 'input':
        if (attr(n, 'type') === 'checkbox') { b.flush(); b.todo = attr(n, 'checked') !== undefined; }
        return;
      case 'p': case 'div': case 'section': case 'article': case 'main': case 'header': case 'footer': case 'aside': case 'nav':
      case 'figure': case 'figcaption': case 'address': case 'dl': case 'dt': case 'dd': case 'li': case 'form': case 'details': case 'summary': case 'center':
        if (/-en-codeblock:\s*true|--en-codeblock:\s*true/.test(css)) {
          b.block({ type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text: plain(n).replace(/\n+$/, '') || ' ' }] });
          return;
        }
        b.flush();
        visitAll(b, n.childNodes, marks, next);
        b.flush();
        return;
      default: visitAll(b, n.childNodes, marks, next);
    }
  };

  const content = build(root.childNodes);
  return { type: 'doc', content: orParagraph(content) };
}

export function fromPlaintext(text: string): Node {
  return {
    type: 'doc',
    content: text.split(/\r?\n/).map((l) => (l.trim() ? { type: 'paragraph', content: [{ type: 'text', text: l }] } : { type: 'paragraph' })),
  };
}
