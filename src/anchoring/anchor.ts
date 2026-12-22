// ContextLock section anchoring and comparison engine.
//
// Pure and deterministic: no Forge, network or storage access. Given Confluence storage-format
// XHTML it splits the page into heading sections, hashes a normalized form of each section,
// and decides whether a previously captured anchor is unchanged, changed, relocated,
// ambiguous or lost. Ported from the Spike 4 prototype (spikes/spike4/anchor-v2.mjs).
//
// Normalization rules (each one fixes a failure seen on realistic storage format):
//  - A small tag tokenizer decides per element instead of stripping all tags.
//  - Whitelisted semantic attributes become text (link targets, mentions, dates, images).
//  - Editor noise is dropped (task ids/uuids, placeholders, ADF fallback copy, Jira serverId,
//    anchor macros). Other attributes are never hashed.
//  - Entities are decoded and Unicode-normalized (NFC, quotes, dashes, nbsp). Case is kept in
//    section text (identifiers, keys, URLs); only heading paths and similarity are case-insensitive.
//  - A heading inside a macro body (expand, panel) ends its section when that body closes.
//  - Heading titles ignore text from macros inside the heading.
//
// Strict hash (Milestone 3 guard). The normalized hash deliberately ignores three things: a space
// inserted at an inline tag boundary (#5), whitespace inside code blocks (#6) and a bare "<" (#7).
// A second, strict form keeps them. When the normalized hashes match but the strict ones do not,
// check() keeps its status and adds `lossy: true`, so a caller can ask a human instead of
// reporting "unchanged". The status semantics of the M2 engine are unchanged.
import { createHash } from 'node:crypto';

export type AnchorStatus = 'unchanged' | 'changed' | 'relocated' | 'ambiguous' | 'anchor-lost';

export interface Section {
  /** Heading path, for example "overview > refund window". */
  key: string;
  /** 1-based index among sections sharing the same key. */
  occurrence: number;
  title: string;
  /** Normalized section text, including child headings and sections. */
  text: string;
  /** SHA-256 hex of `text`. */
  hash: string;
  /** SHA-256 hex of the strict form (keeps inline spacing, code whitespace and bare "<"). */
  strictHash: string;
}

export interface Anchor {
  /** 'section' anchors one heading section; 'page' hashes the whole page (fallback for pages without headings). */
  scope: 'section' | 'page';
  /** Heading path for section anchors; '' for page anchors. */
  key: string;
  occurrence: number;
  hash: string;
  /** Normalized text, at most EXCERPT_LIMIT characters. Used for fuzzy re-anchor suggestions. */
  excerpt: string;
  /** Strict-form hash. Absent on anchors captured before Milestone 3: then no lossy check. */
  strictHash?: string;
}

export interface CheckResult {
  status: AnchorStatus;
  /** The section the anchor now points at, when one could be identified. */
  match: Section | null;
  /** True when `match` is only a similarity-based suggestion a human must confirm. */
  suggestion?: boolean;
  /** Set when the normalized text matches but the strict form differs: a whitespace-only,
   *  code-indentation or markup-character change the normalized comparison cannot see. */
  lossy?: true;
}

export const EXCERPT_LIMIT = 2000;
const SUGGESTION_THRESHOLD = 0.6;

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: "'", lsquo: "'",
  rdquo: '"', ldquo: '"', ndash: '-', mdash: '-', hellip: '...',
};

// One pass, so a decoded '&' never starts a second entity (&#38;lt; stays "&lt;").
// Out-of-range code points and unknown names (including Object prototype keys) stay literal.
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith('#')) {
      const cp = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    const name = e.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : m;
  });
}

function normalizeText(s: string): string {
  return decodeEntities(s)
    // NFC only: NFKC would fold compatibility characters (m² -> m2), hiding real edits.
    .normalize('NFC')
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Heading titles compare case-insensitively, so a recased heading keeps its anchor. */
const normalizeTitle = (s: string): string => normalizeText(s).toLowerCase();

/** Attributes whose value is content, not presentation. */
const SEMANTIC_ATTRS = ['ri:content-title', 'ri:space-key', 'ri:account-id', 'ri:filename', 'ri:value', 'datetime', 'href'];
/** Elements whose whole subtree is editor noise or a duplicate. */
const SKIPPED_ELEMENTS = new Set(['ac:task-id', 'ac:task-uuid', 'ac:placeholder', 'ac:adf-fallback']);
/** Containers that scope a heading nested inside them. Layout cells are deliberately excluded:
 *  a layout is visual, and a section may flow across its columns. */
const SCOPE_ELEMENTS = new Set(['ac:rich-text-body', 'ac:adf-content', 'td', 'th']);
const VOID_ELEMENTS = new Set(['br', 'hr', 'col', 'img', 'input']);

type Item =
  // s: normalized-path text; strict: the same text for the strict form
  | { t: 'text'; s: string; strict: string }
  // a block-level boundary: the strict form puts a line break here
  | { t: 'sep' }
  // title: lowercased, for heading paths; raw: case kept, for the text of enclosing sections
  | { t: 'h'; level: number; depth: number; title: string; raw: string }
  | { t: 'close'; depth: number };

interface OpenElement {
  name: string;
  /** Subtree is noise and is not hashed. */
  skip: boolean;
  macro: boolean;
  /** Malformed markup: closed implicitly when a block element opens (all skipped elements except the ADF fallback, which legitimately contains blocks). */
  autoClose: boolean;
}

function parseAttributes(raw: string): Record<string, string> {
  return Object.fromEntries(
    [...raw.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], m[2] ?? m[3] ?? '']),
  );
}

// Attribute values may be double- or single-quoted.
const TOKEN_RE = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;

/** Block elements that implicitly close a heading or noise element left open by malformed markup. */
/** Inline elements: no boundary in the strict form, so "un<b>safe</b>" stays one word. Everything else is a boundary. */
const INLINE_ELEMENTS = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'span', 'code', 'sup', 'sub',
  'small', 'big', 'mark', 'font', 'time', 'ac:link', 'ac:link-body', 'ac:plain-text-link-body', 'ac:inline-comment-marker']);

/** Strict piece of ordinary text: same folding as normalizeText, but spaces at the edges are kept. */
const strictText = (s: string): string => decodeEntities(s)
  .normalize('NFC')
  .replace(/[‘’‛]/g, "'")
  .replace(/[“”]/g, '"')
  .replace(/[–—]/g, '-')
  .replace(/\s+/g, ' ');

/** Joins strict pieces: boundaries become one line break, and code bodies keep every character. */
// Pieces go into an array and only the last piece is trimmed, so long pages stay linear.
function joinStrict(items: Item[]): string {
  const out: string[] = [];
  const last = () => out.at(-1) ?? '\n';
  for (const it of items) {
    if (it.t === 'text') {
      let p = it.strict;
      if (last().endsWith('\n') || last().endsWith(' ')) p = p.replace(/^ +/, '');
      if (p) out.push(p);
    } else {
      while (out.length && last().endsWith(' ')) {
        const trimmed = last().replace(/ +$/, '');
        if (trimmed) out[out.length - 1] = trimmed; else out.pop();
      }
      if (!last().endsWith('\n')) out.push('\n');
      if (it.t === 'h') out.push(it.raw + '\n');
    }
  }
  return out.join('').replace(/[ \n]+$/, '');
}

const BLOCK_ELEMENTS = new Set(['p', 'div', 'table', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ac:layout', 'ac:layout-section', 'ac:layout-cell', 'ac:task-list', 'ac:adf-extension']);

/** Flattens storage format into a linear stream of text, heading and scope-close items. */
function tokenize(body: string): Item[] {
  if (typeof body !== 'string') throw new TypeError('page body must be a string');
  const items: Item[] = [];
  const stack: OpenElement[] = [];
  let depth = 0;
  let skipDepth = 0; // open skipped elements; a counter keeps skipping() O(1)
  let heading: { level: number; depth: number; parts: string[]; macroParts: string[]; el: OpenElement } | null = null;
  const skipping = () => skipDepth > 0;
  const flushHeading = () => {
    if (!heading) return;
    const joined = heading.parts.join(' ');
    items.push({ t: 'h', level: heading.level, depth: heading.depth, title: normalizeTitle(joined), raw: normalizeText(joined) });
    // Macro text inside a heading (a status lozenge, say) is content, not part of the key.
    if (heading.macroParts.length) {
      const s = heading.macroParts.join(' ');
      items.push({ t: 'text', s, strict: strictText(s) });
    }
    heading = null;
  };

  const emit = (s: string, strict = strictText(s)) => {
    if (skipping()) return;
    if (!s.trim()) {
      // Whitespace between inline tags still separates words in the strict form.
      if (!heading) items.push({ t: 'text', s: '', strict });
      return;
    }
    if (heading) {
      const at = stack.lastIndexOf(heading.el);
      const inMacro = stack.slice(at + 1).some((e) => e.macro);
      (inMacro ? heading.macroParts : heading.parts).push(s);
      return;
    }
    items.push({ t: 'text', s, strict });
  };
  const boundary = () => { if (!skipping() && !heading) items.push({ t: 'sep' }); };

  let pos = 0;
  for (const m of body.matchAll(TOKEN_RE)) {
    // Characters no token matched (a bare "<"): invisible to the normalized form, kept in the strict one.
    if (m.index > pos && !skipping() && !heading) items.push({ t: 'text', s: '', strict: body.slice(pos, m.index) });
    pos = m.index + m[0].length;
    const [, cdata, close, name, rawAttrs, selfClose, text] = m;
    // Code bodies: the strict form keeps every character (line endings unified), fenced by \u0002.
    if (cdata !== undefined) { emit(` ${cdata} `, `\u0002${cdata.replace(/\r\n?/g, '\n')}\u0002`); continue; }
    if (text !== undefined) { emit(text); continue; }
    if (!name) continue; // comment
    const tag = name.toLowerCase();
    if (!INLINE_ELEMENTS.has(tag)) boundary();

    if (close) {
      let i = stack.length - 1;
      while (i >= 0 && stack[i]?.name !== tag) i--;
      if (i < 0) continue; // stray closing tag
      // Close the matched element and anything left open inside it (malformed markup).
      const removed = stack.splice(i);
      if (heading && removed.includes(heading.el)) flushHeading();
      for (const e of removed.reverse()) {
        if (e.skip) skipDepth--;
        if (SCOPE_ELEMENTS.has(e.name)) { depth--; items.push({ t: 'close', depth }); }
      }
      continue;
    }

    // Guarded: auto-closed elements are always skipped ones, so the scan is only needed while
    // something is skipped or a heading is open (keeps stacked unclosed blocks linear).
    if (BLOCK_ELEMENTS.has(tag) && (skipDepth > 0 || heading)) {
      // Malformed markup: a block element closes an unclosed heading and unclosed noise
      // elements, so they cannot swallow or hide the rest of the page.
      for (let k = stack.length - 1; k >= 0; k--) {
        const e = stack[k]!;
        if (e.autoClose || e === heading?.el) {
          stack.splice(k, 1);
          if (e.skip) skipDepth--;
        }
      }
      flushHeading();
    }
    const attrs = parseAttributes(rawAttrs ?? '');
    if (tag === 'ac:emoticon' && !skipping()) emit(` [emoticon=${attrs['ac:emoji-shortname'] ?? attrs['ac:name'] ?? ''}] `);
    const macroName = tag === 'ac:structured-macro' ? attrs['ac:name'] : undefined;
    const skip = SKIPPED_ELEMENTS.has(tag) || macroName === 'anchor'
      || (tag === 'ac:parameter' && attrs['ac:name'] === 'serverId');
    if (!skipping() && !skip) {
      const semantic = SEMANTIC_ATTRS.filter((k) => attrs[k]).map((k) => `[${k}=${attrs[k]}]`).join(' ');
      if (semantic) emit(` ${semantic} `);
    }
    if (selfClose || VOID_ELEMENTS.has(tag)) continue;
    const el: OpenElement = { name: tag, skip, macro: macroName !== undefined, autoClose: skip && tag !== 'ac:adf-fallback' };
    stack.push(el);
    if (skip) skipDepth++;
    if (SCOPE_ELEMENTS.has(tag)) depth++;
    const h = /^h([1-6])$/.exec(tag);
    if (h) heading = { level: Number(h[1]), depth, parts: [], macroParts: [], el };
  }
  if (pos < body.length && !skipping() && !heading) items.push({ t: 'text', s: '', strict: body.slice(pos) });
  flushHeading(); // heading still open at end of body
  return items;
}

/** Splits a page into heading sections, each with its heading path, occurrence and hash. */
export function sections(body: string): Section[] {
  const items = tokenize(body);
  const out: Section[] = [];
  const path: { level: number; depth: number; title: string }[] = [];
  const seen = new Map<string, number>(); // a Map, so keys like "constructor" are safe

  items.forEach((it, i) => {
    if (it.t === 'close') {
      while (path.length && path.at(-1)!.depth > it.depth) path.pop();
      return;
    }
    if (it.t !== 'h') return;
    while (path.length && path.at(-1)!.depth === it.depth && path.at(-1)!.level >= it.level) path.pop();
    const key = [...path.map((p) => p.title), it.title].join(' > ');
    path.push(it);

    // Section body: until a heading of same-or-higher level at the same-or-shallower depth,
    // or until the container holding this heading closes.
    const parts: string[] = [];
    let end = i + 1;
    for (; end < items.length; end++) {
      const n = items[end]!;
      if (n.t === 'close' && n.depth < it.depth) break;
      if (n.t === 'h' && n.depth <= it.depth && n.level <= it.level) break;
      if (n.t === 'text') parts.push(n.s);
      if (n.t === 'h') parts.push(n.raw);
    }
    const text = normalizeText(parts.join(' '));
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    const strictHash = sha256(joinStrict(items.slice(i + 1, end)));
    out.push({ key, occurrence, title: it.title, text, hash: sha256(text), strictHash });
  });
  return out;
}

/** Captures an anchor on one section. Throws if the section does not exist. */
export function capture(body: string, key: string, occurrence = 1): Anchor {
  const s = sections(body).find((x) => x.key === key && x.occurrence === occurrence);
  if (!s) throw new Error(`section not found: ${key} #${occurrence}`);
  return { scope: 'section', key, occurrence, hash: s.hash, excerpt: s.text.slice(0, EXCERPT_LIMIT), strictHash: s.strictHash };
}

/** Normalized text of the whole page, headings included. */
function pageText(body: string): { text: string; strictHash: string } {
  const items = tokenize(body);
  const parts = items.flatMap((it) => (it.t === 'text' ? [it.s] : it.t === 'h' ? [it.raw] : []));
  return { text: normalizeText(parts.join(' ')), strictHash: sha256(joinStrict(items)) };
}

/** Captures a whole-page anchor: the fallback for pages without usable headings. Noisier, never misses. */
export function capturePage(body: string): Anchor {
  const { text, strictHash } = pageText(body);
  return { scope: 'page', key: '', occurrence: 1, hash: sha256(text), excerpt: text.slice(0, EXCERPT_LIMIT), strictHash };
}

// Similarity is case-insensitive: it only suggests a match for a human to confirm.
const tokenSet = (s: string) => new Set(s.toLowerCase().split(' ').filter(Boolean));
function jaccard(a: string, b: string): number {
  const A = tokenSet(a);
  const B = tokenSet(b);
  const shared = [...A].filter((x) => B.has(x)).length;
  return shared / (A.size + B.size - shared || 1);
}

/** Compares a captured anchor against the current page body. */
export function check(anchor: Anchor, body: string): CheckResult {
  // Normalized text matches; flag it when the strict form shows a difference the normalizer hid.
  const withGuard = (r: CheckResult, strictHash: string): CheckResult =>
    anchor.strictHash !== undefined && anchor.strictHash !== strictHash ? { ...r, lossy: true } : r;

  if (anchor.scope === 'page') {
    const page = pageText(body);
    if (sha256(page.text) !== anchor.hash) return { status: 'changed', match: null };
    return withGuard({ status: 'unchanged', match: null }, page.strictHash);
  }
  const all = sections(body);
  const exact = all.find((x) => x.key === anchor.key && x.occurrence === anchor.occurrence);
  if (exact && exact.hash === anchor.hash) return withGuard({ status: 'unchanged', match: exact }, exact.strictHash);

  // Same content elsewhere: heading renamed, section moved, or duplicate reordered.
  const sameHash = all.filter((x) => x.hash === anchor.hash);
  if (sameHash.length === 1) return withGuard({ status: 'relocated', match: sameHash[0]! }, sameHash[0]!.strictHash);
  if (sameHash.length > 1) return { status: 'ambiguous', match: null };
  if (exact) return { status: 'changed', match: exact };

  // Heading renamed AND content edited: suggest the most similar section; a human confirms.
  let best: { section: Section; sim: number } | null = null;
  for (const section of all) {
    const sim = jaccard(section.text, anchor.excerpt);
    if (!best || sim > best.sim) best = { section, sim };
  }
  if (best && best.sim >= SUGGESTION_THRESHOLD) return { status: 'anchor-lost', match: best.section, suggestion: true };
  return { status: 'anchor-lost', match: null };
}
