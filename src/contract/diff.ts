// Word diff between the stored excerpt and the observed one, for the human revalidation view.
// Excerpts are normalized single-spaced text, so words are split on spaces.
import { EXCERPT_LIMIT } from '../anchoring/anchor';
import type { DiffOp, ExcerptDiff } from './model';

/** Above this many words per side the LCS table gets large; show a whole replacement instead. */
const MAX_WORDS = 1500;

export function excerptDiff(before: string, after: string): ExcerptDiff {
  const truncated = before.length >= EXCERPT_LIMIT || after.length >= EXCERPT_LIMIT;
  const a = before.split(' ').filter(Boolean);
  const b = after.split(' ').filter(Boolean);
  const raw: DiffOp[] = a.length > MAX_WORDS || b.length > MAX_WORDS
    ? [...a.map((text) => ({ op: 'delete' as const, text })), ...b.map((text) => ({ op: 'insert' as const, text }))]
    : lcsOps(a, b);

  // Merge runs of the same operation into one phrase.
  const ops: DiffOp[] = [];
  for (const o of raw) {
    const last = ops.at(-1);
    if (last && last.op === o.op) last.text += ` ${o.text}`;
    else ops.push({ ...o });
  }
  return { ops, identical: before === after, truncated };
}

function lcsOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  // len[i * (m + 1) + j] = LCS length of a[i..] and b[j..]
  const len = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * (m + 1) + j] = a[i] === b[j]
        ? len[(i + 1) * (m + 1) + j + 1]! + 1
        : Math.max(len[(i + 1) * (m + 1) + j]!, len[i * (m + 1) + j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ op: 'equal', text: a[i]! }); i++; j++; }
    else if (len[(i + 1) * (m + 1) + j]! >= len[i * (m + 1) + j + 1]!) ops.push({ op: 'delete', text: a[i++]! });
    else ops.push({ op: 'insert', text: b[j++]! });
  }
  while (i < n) ops.push({ op: 'delete', text: a[i++]! });
  while (j < m) ops.push({ op: 'insert', text: b[j++]! });
  return ops;
}
