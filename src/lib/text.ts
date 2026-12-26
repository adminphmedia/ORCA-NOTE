/** Lower-case and strip diacritics, so "Žluťoučký" equals "zlutoucky". */
export const normalize = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const CASE_ENDINGS: [minLength: number, endings: string[]][] = [
  [8, ['atech']],
  [7, ['atum', 'etem']],
  [6, ['ech', 'ich', 'eho', 'emi', 'emu', 'ete', 'eti', 'iho', 'imi', 'imu', 'ach', 'ata', 'aty', 'ych', 'ama', 'ami', 'ove', 'ovi', 'ymi']],
  [5, ['em', 'es', 'im', 'um', 'at', 'am', 'os', 'us', 'ym', 'mi', 'ou']],
  [4, ['a', 'e', 'i', 'o', 'u', 'y']],
];

/**
 * Light Czech stemmer after Dolamic & Savoy, working on text without diacritics so a query typed
 * without accents still matches. The same function is used for the index and for queries.
 */
export function stem(word: string): string {
  let w = word;
  for (const [min, endings] of CASE_ENDINGS) {
    const hit = w.length >= min && endings.find((e) => w.endsWith(e));
    if (hit) {
      w = w.slice(0, -hit.length);
      break;
    }
  }
  if (w.length > 5) {
    const poss = ['ov', 'in', 'uv'].find((e) => w.endsWith(e));
    if (poss) w = w.slice(0, -2);
  }
  if (w.length < 3) return w;
  if (w.endsWith('ct')) return `${w.slice(0, -2)}ck`;
  if (w.endsWith('st')) return `${w.slice(0, -2)}sk`;
  if (w.endsWith('c')) return `${w.slice(0, -1)}k`;
  if (w.endsWith('z')) return `${w.slice(0, -1)}h`;
  if (w.length > 3 && w.at(-2) === 'e') return w.slice(0, -2) + w.at(-1);
  return w;
}

export const words = (s: string) => normalize(s).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Input for to_tsvector('simple', …): every word in its exact and stemmed form. */
export function indexText(s: string, limit = 400_000): string {
  const seen = new Set<string>();
  for (const w of words(s.slice(0, limit))) {
    if (w.length > 80) continue;
    seen.add(w);
    seen.add(`_${stem(w)}`);
  }
  return [...seen].map((w) => w.replace('_', 'st0')).join(' ');
}

/** tsquery text for one search word: same stem, or a longer word that starts with it. */
export function termQuery(word: string): string {
  const exact = word.length >= 3 ? `${word}:*` : word;
  return `(st0${stem(word)} | ${exact})`;
}

/** Cuts a passage around the first match and returns it with highlighted ranges. */
export function snippet(text: string, terms: string[], width = 200): { text: string; highlights: [number, number][] } {
  const stems = new Set(terms.map(stem));
  const matches = (w: string) => stems.has(stem(w)) || terms.some((t) => t.length >= 3 && w.startsWith(t));
  const source = text.slice(0, 400_000);
  const token = /[\p{L}\p{N}\p{M}]+/gu;
  let first = -1;
  for (let m = token.exec(source); m; m = token.exec(source)) {
    if (matches(normalize(m[0]))) {
      first = m.index;
      break;
    }
  }
  const start = Math.max(0, first - 60);
  const cut = source.slice(start, start + width);
  const highlights: [number, number][] = [];
  token.lastIndex = 0;
  for (const m of cut.matchAll(token)) {
    if (matches(normalize(m[0]))) highlights.push([m.index, m.index + m[0].length]);
  }
  return { text: cut, highlights };
}
