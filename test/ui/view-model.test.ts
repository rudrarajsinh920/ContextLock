// Presentation logic for the issue panel. Pure functions: the UI Kit components only render them.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ASSUMPTION_STATUSES, AUDIT_ACTIONS, CHANGE_REASONS, contractStatus, DISCLAIMER, STATUS_SEVERITY } from '../../src/contract/model.ts';
import {
  absoluteTime, ACTION_TEXT, attentionText, charsLeft, checkedText, clockTime, dayLabel, DECISION, WHOLE_PAGE_HELP, diffSummary, diffView, ERROR_CODES, errorText, errorTitle, GROUPS,
  groupAssumptions, historyRows, NO_REPLACEMENT_HELP, pageHref, REASON_TEXT, relativeTime, replacementOptions, RESOLUTION_COPY, resolutionLozenge, resolutionText,
  RESOLVE_INTRO, sectionText, STATUS,
} from '../../src/ui/view-model.ts';

describe('status presentation', () => {
  test('every status and the empty contract have a label, a lozenge appearance and a summary', () => {
    for (const s of [...ASSUMPTION_STATUSES, 'empty'] as const) {
      assert.ok(STATUS[s].label && STATUS[s].appearance && STATUS[s].summary, s);
    }
  });

  test('only "current" is shown as success; unavailable sources never look healthy', () => {
    const success = Object.entries(STATUS).filter(([, v]) => v.appearance === 'success').map(([k]) => k);
    assert.deepEqual(success, ['current']);
    assert.notEqual(STATUS.unverifiable.label.toLowerCase(), 'current');
  });

  test('every change reason and audit action has text', () => {
    for (const r of CHANGE_REASONS) assert.ok(REASON_TEXT[r], r);
    for (const a of AUDIT_ACTIONS) assert.ok(ACTION_TEXT[a], a);
  });
});

describe('error text', () => {
  test('known codes get specific text; unknown codes get a generic message that echoes nothing', () => {
    assert.match(errorText('stale-revision'), /changed/i);
    assert.match(errorText('forbidden-source'), /read/i);
    const unknown = errorText('<script>secret-page-title</script>');
    assert.ok(!unknown.includes('secret'));
  });
});

describe('word diff view', () => {
  const ops = (...pairs: [('equal' | 'insert' | 'delete'), string][]) => pairs.map(([op, text]) => ({ op, text }));

  test('maps operations to same, added and removed segments', () => {
    const v = diffView({ ops: ops(['equal', 'Window is'], ['delete', '30'], ['insert', '14'], ['equal', 'days.']), identical: false, truncated: false });
    assert.deepEqual(v.segments.map((s) => s.kind), ['same', 'removed', 'added', 'same']);
    assert.equal(v.note, undefined);
  });

  test('long unchanged runs are shortened around the changes', () => {
    const long = Array.from({ length: 100 }, (_, i) => `w${i}`).join(' ');
    const v = diffView({ ops: ops(['equal', long], ['insert', 'new'], ['equal', long]), identical: false, truncated: false }, 5);
    const [before, , after] = v.segments;
    assert.equal(before?.text, '… w95 w96 w97 w98 w99');
    assert.equal(after?.text, 'w0 w1 w2 w3 w4 …');
  });

  test('identical excerpts and truncated excerpts carry a note, so "no visible difference" is never silent', () => {
    assert.match(diffView({ ops: ops(['equal', 'a b']), identical: true, truncated: false }).note ?? '', /not visible/i);
    assert.match(diffView({ ops: ops(['insert', 'a']), identical: false, truncated: true }).note ?? '', /beyond/i);
  });
});

describe('check time text', () => {
  test('a valid time is shown; a missing or malformed one shows nothing', () => {
    assert.match(checkedText('2026-12-05T10:00:00.000Z') ?? '', /^Source last checked /);
    assert.equal(checkedText(undefined), null);
    assert.equal(checkedText('yesterday'), null);
  });
});

describe('M9.1 status semantics', () => {
  const entries = Object.entries(STATUS);

  // M9.8: replaces "no two statuses look alike". Colour is never the only signal, so what must be unique is the label.
  // Appearance follows meaning: two statuses may share one when they mean the same kind of thing (a closed-out or empty contract is neutral).
  test('every status has its own label and a non-empty summary, so colour is never the only signal', () => {
    const labels = entries.map(([, v]) => v.label);
    assert.equal(new Set(labels).size, labels.length, labels.join(', '));
    for (const [k, v] of entries) assert.ok(v.label.trim() && v.summary.trim(), k);
  });

  test('appearance follows meaning: success only for current, danger only where a person said or the page is gone, neutral where nothing is watched', () => {
    const by = (appearance: string) => entries.filter(([, v]) => v.appearance === appearance).map(([k]) => k).sort();
    assert.deepEqual(by('success'), ['current']);
    assert.deepEqual(by('danger'), ['invalidated', 'source-deleted']);
    assert.deepEqual(by('warning'), ['needs-revalidation', 'unverifiable']);
    assert.deepEqual(by('neutral'), ['empty', 'resolved']);
    assert.deepEqual(by('information'), []);
  });

  test('statuses that share an appearance still differ in bold or in their label', () => {
    for (const [i, [k1, v1]] of entries.entries()) {
      for (const [k2, v2] of entries.slice(i + 1)) {
        if (v1.appearance === v2.appearance && v1.isBold === v2.isBold) assert.notEqual(v1.label, v2.label, `${k1} and ${k2}`);
      }
    }
  });

  test('an unresolved invalidated assumption never outranks one that needs source review, so the invalidated summary cannot hide it', () => {
    const w = (...status: ('invalidated' | 'needs-revalidation' | 'unverifiable' | 'source-deleted' | 'current')[]) => contractStatus(status.map((s) => ({ status: s })));
    assert.equal(w('invalidated', 'needs-revalidation'), 'needs-revalidation');
    assert.equal(w('invalidated', 'source-deleted'), 'source-deleted');
    assert.equal(w('invalidated', 'unverifiable'), 'unverifiable');
    assert.equal(w('invalidated', 'current'), 'invalidated');
  });

  test('"Current" and the invalidated summary speak about active assumptions, and an invalidated one is not a source change to review', () => {
    assert.match(STATUS.current.summary, /every active assumption/);
    assert.match(STATUS.current.summary, /Resolved assumptions are closed out and not checked/);
    assert.doesNotMatch(STATUS.current.summary, /pinned source/i);
    assert.match(STATUS.invalidated.summary, /active assumption/);
    assert.match(STATUS.invalidated.summary, /resolve it/);
    assert.match(STATUS.invalidated.summary, /no source change needs review/);
    assert.match(STATUS['needs-revalidation'].summary, /source changed/);
    assert.doesNotMatch(DISCLAIMER, /pinned sources/);
    assert.match(DISCLAIMER, /active \(unresolved\) assumptions/);
    assert.match(DISCLAIMER, /does not mean the code is correct/);
  });

  test('bold means a person must act now', () => {
    assert.deepEqual(entries.filter(([, v]) => v.isBold).map(([k]) => k).sort(), ['needs-revalidation', 'source-deleted']);
  });

  test('summaries describe the whole contract, without "this assumption", "please" or "sorry"', () => {
    for (const [k, v] of entries) assert.doesNotMatch(v.summary, /this assumption|please|sorry/i, k);
  });
});

describe('error titles', () => {
  test('every known code has a specific title; unknown codes get a generic one that echoes nothing', () => {
    for (const code of ERROR_CODES) assert.notEqual(errorTitle(code), 'Something went wrong', code);
    assert.equal(errorTitle('stale-revision'), 'Contract was updated');
    const unknown = errorTitle('<script>secret-page-title</script>');
    assert.equal(unknown, 'Something went wrong');
    assert.equal(errorTitle('internal-error'), 'Something went wrong');
  });
});

describe('relative time', () => {
  const now = Date.parse('2026-12-12T12:00:00.000Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

  test('one band per range, then the absolute date after 7 days', () => {
    assert.equal(relativeTime(ago(10_000), now), 'just now');
    assert.match(relativeTime(ago(5 * MIN), now) ?? '', /5 minutes ago/);
    assert.match(relativeTime(ago(3 * HOUR), now) ?? '', /3 hours ago/);
    assert.equal(relativeTime(ago(30 * HOUR), now), 'yesterday');
    assert.match(relativeTime(ago(3 * DAY), now) ?? '', /3 days ago/);
    const old = ago(10 * DAY);
    assert.equal(relativeTime(old, now), new Date(old).toLocaleDateString());
  });

  test('a small clock skew reads as "just now"; a far-future, missing or malformed time does not pretend', () => {
    assert.equal(relativeTime(ago(-2 * MIN), now), 'just now');
    const future = ago(-2 * DAY);
    assert.equal(relativeTime(future, now), new Date(future).toLocaleDateString());
    assert.equal(relativeTime(undefined, now), null);
    assert.equal(relativeTime('yesterday', now), null);
    assert.equal(absoluteTime('yesterday'), null);
    assert.equal(absoluteTime(ago(0)), new Date(now).toLocaleString());
  });

  test('checkedText keeps its prefix with relative time', () => {
    assert.match(checkedText(ago(2 * HOUR), now) ?? '', /^Source last checked 2 hours ago$/);
  });
});

describe('M9.2 source line and change summary', () => {
  test('page links are built from a numeric id only', () => {
    assert.equal(pageHref('123'), '/wiki/pages/viewpage.action?pageId=123');
    assert.equal(pageHref('javascript:alert(1)'), null);
    assert.equal(pageHref('12/../x'), null);
  });

  test('section text names the section or the whole page', () => {
    assert.equal(sectionText('Refunds > Window'), 'Section "Refunds > Window"');
    assert.equal(sectionText(''), 'Whole page');
    assert.equal(sectionText(undefined), 'Whole page');
  });

  test('change summary counts words and leaves out zero counts', () => {
    const d = (...ops: [('equal' | 'insert' | 'delete'), string][]) => ({ ops: ops.map(([op, text]) => ({ op, text })), identical: false, truncated: false });
    assert.equal(diffSummary(d(['equal', 'a b'], ['delete', '30 days'], ['insert', '14'])), '2 words removed, 1 added');
    assert.equal(diffSummary(d(['delete', 'gone'])), '1 word removed');
    assert.equal(diffSummary(d(['insert', 'new words here'])), '3 words added');
    assert.equal(diffSummary(d(['equal', 'same'])), null);
  });
});

describe('M9.3 attention grouping', () => {
  const list = (...statuses: (typeof ASSUMPTION_STATUSES)[number][]) => statuses.map((status, i) => ({ id: `a${i}`, status }));

  test('every status belongs to exactly one group', () => {
    const all = GROUPS.flatMap((g) => g.statuses);
    assert.deepEqual([...all].sort(), [...ASSUMPTION_STATUSES].sort());
  });

  test('groups follow severity, and the first card has the contract status', () => {
    const worst = GROUPS.map((g) => Math.min(...g.statuses.map((s) => STATUS_SEVERITY.indexOf(s))));
    assert.deepEqual(worst, [...worst].sort((x, y) => x - y));
    const items = list('current', 'invalidated', 'unverifiable', 'needs-revalidation');
    assert.equal(groupAssumptions(items)[0]?.items[0]?.status, contractStatus(items));
  });

  test('inside a group: worst first, equal statuses keep pin order; empty groups are dropped', () => {
    const g = groupAssumptions(list('unverifiable', 'needs-revalidation', 'source-deleted', 'unverifiable', 'current'));
    assert.deepEqual(g.map((x) => x.id), ['attention', 'current']);
    assert.deepEqual(g[0]?.items.map((a) => a.id), ['a1', 'a2', 'a0', 'a3']);
    assert.deepEqual(groupAssumptions(list('current', 'current')).map((x) => x.id), ['current']);
    assert.deepEqual(groupAssumptions([]), []);
  });

  test('attention text counts only statuses someone must act on', () => {
    assert.equal(attentionText(list('current', 'invalidated')), null);
    assert.equal(attentionText(list('unverifiable', 'current', 'invalidated')), '1 of 3 needs attention');
    assert.equal(attentionText(list('needs-revalidation', 'source-deleted', 'current')), '2 of 3 need attention');
  });
});

describe('M9.4 history ledger', () => {
  // Local noon, so day boundaries do not depend on the test machine's time zone.
  const now = new Date(2026, 11, 12, 12, 0).getTime();
  const at = (daysAgo: number, hour = 10) => new Date(2026, 11, 12 - daysAgo, hour, 0).toISOString();
  type Ev = { id: string; at: string; action: (typeof AUDIT_ACTIONS)[number]; actor: { kind: string }; assumptionId: string };
  let n = 0;
  const ev = (action: Ev['action'], assumptionId: string, when = at(0), actor = 'system'): Ev => ({ id: `e${++n}`, at: when, action, actor: { kind: actor }, assumptionId });
  const checked = (id: string, when?: string) => ev('change-ignored', id, when);
  const counted = (days: ReturnType<typeof historyRows<Ev>>) => days.reduce((s, d) => s + d.rows.reduce((t, r) => t + r.count, 0), 0);

  test('day labels follow the local calendar; a malformed time gives null', () => {
    assert.equal(dayLabel(at(0, 1), now), 'Today');
    assert.equal(dayLabel(at(1, 23), now), 'Yesterday');
    assert.equal(dayLabel(at(2), now), new Date(at(2)).toLocaleDateString());
    assert.equal(dayLabel('nope', now), null);
  });

  test('clock time is a local time string, null when malformed', () => {
    assert.equal(clockTime(at(0, 14)), new Date(at(0, 14)).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
    assert.equal(clockTime(undefined), null);
  });

  test('repeated checks of one assumption become one row with a count', () => {
    const days = historyRows([checked('a1'), checked('a1'), checked('a1')], now);
    assert.deepEqual(days.map((d) => d.rows.map((r) => [r.event.assumptionId, r.count])), [[['a1', 3]]]);
  });

  test('interleaved checks (one page edit writes one per assumption) merge per assumption', () => {
    const days = historyRows([checked('a2'), checked('a1'), checked('a2'), checked('a1')], now);
    assert.deepEqual(days[0]?.rows.map((r) => [r.event.assumptionId, r.count]), [['a2', 2], ['a1', 2]]);
  });

  test('a human event or another action ends the run; nothing moves past a decision', () => {
    const input = [checked('a1'), ev('revalidated', 'a1', at(0), 'user'), checked('a1'), ev('change-detected', 'a1'), checked('a1')];
    const days = historyRows(input, now);
    assert.deepEqual(days[0]?.rows.map((r) => [r.event.action, r.count]),
      [['change-ignored', 1], ['revalidated', 1], ['change-ignored', 1], ['change-detected', 1], ['change-ignored', 1]]);
    assert.equal(counted(days), input.length);
  });

  test('days split runs; malformed times go under "Unknown date"; every event is counted once', () => {
    const input = [checked('a1', at(0)), checked('a1', at(1)), ev('assumption-added', 'a1', 'bad', 'user')];
    const days = historyRows(input, now);
    assert.deepEqual(days.map((d) => d.day), ['Today', 'Yesterday', 'Unknown date']);
    assert.equal(counted(days), input.length);
  });
});

describe('M9.5 modal copy', () => {
  test('characters left counts down, uses the singular, and never goes negative', () => {
    assert.equal(charsLeft('', 500), '500 characters left');
    assert.equal(charsLeft('abc', 500), '497 characters left');
    assert.equal(charsLeft('x'.repeat(499), 500), '1 character left');
    assert.equal(charsLeft('x'.repeat(500), 500), '0 characters left');
    assert.equal(charsLeft('x'.repeat(600), 500), '0 characters left');
  });

  test('each decision has its own button, option text and reason prompt; only "no longer true" is danger', () => {
    assert.deepEqual(Object.keys(DECISION).sort(), ['invalidated', 'still-valid']);
    assert.equal(DECISION.invalidated.appearance, 'danger');
    assert.equal(DECISION['still-valid'].appearance, 'primary');
    assert.notEqual(DECISION.invalidated.button, DECISION['still-valid'].button);
    assert.notEqual(DECISION.invalidated.reasonPlaceholder, DECISION['still-valid'].reasonPlaceholder);
    assert.equal(DECISION.invalidated.button, 'Mark no longer true');
  });

  test('new copy has no "please" or "sorry", and History uses the same wording as the button', () => {
    const copy = [WHOLE_PAGE_HELP, ...Object.values(DECISION).flatMap((d) => [d.option, d.button, d.reasonPlaceholder])];
    for (const c of copy) assert.doesNotMatch(c, /please|sorry/i, c);
    assert.equal(ACTION_TEXT.invalidated, 'Marked no longer true');
  });
});

describe('M9.6 resolution presentation', () => {
  const item = (id: string, status: (typeof ASSUMPTION_STATUSES)[number], resolution?: { kind: 'superseded' | 'retired' }) => ({ id, status, ...(resolution ? { resolution } : {}) });

  test('a resolved assumption leaves "No longer true" for its own last group, whatever its stored status', () => {
    const g = groupAssumptions([item('a', 'invalidated'), item('b', 'invalidated', { kind: 'retired' }), item('c', 'current'), item('d', 'needs-revalidation')]);
    assert.deepEqual(g.map((x) => [x.id, x.items.map((i) => i.id)]), [['attention', ['d']], ['invalidated', ['a']], ['current', ['c']], ['resolved', ['b']]]);
    assert.equal(g.at(-1)?.heading, 'Resolved');
  });

  test('resolved assumptions never count as needing attention', () => {
    assert.equal(attentionText([item('a', 'invalidated', { kind: 'retired' }), item('b', 'current')]), null);
  });

  test('the all-resolved contract has its own status, its own label, neutral like "No assumptions", never success or danger', () => {
    const resolved = STATUS.resolved;
    assert.equal(resolved.label, 'No active assumptions');
    assert.equal(resolved.isBold, false);
    assert.notEqual(resolved.appearance, 'success', 'nothing is watched, so it never looks healthy');
    assert.notEqual(resolved.appearance, 'danger');
    assert.equal(resolved.appearance, 'neutral', 'nothing is watched, so it is neutral like "No assumptions"; only the label differs');
    assert.notEqual(resolved.label, STATUS.empty.label);
    assert.match(resolved.summary, /does not prove/);
  });

  test('resolution rows are neutral and not bold; each kind has its own label', () => {
    for (const kind of ['superseded', 'retired'] as const) {
      const l = resolutionLozenge(kind);
      assert.deepEqual([l.appearance, l.isBold], ['neutral', false]);
    }
    assert.notEqual(resolutionLozenge('superseded').label, resolutionLozenge('retired').label);
  });

  test('resolution text names the replacement from the same contract and never invents one', () => {
    const byId = new Map([['a-2', 'Refunds are allowed for 14 days']]);
    assert.equal(resolutionText({ kind: 'superseded', supersededBy: 'a-2' }, byId), 'Replaced by: Refunds are allowed for 14 days');
    assert.equal(resolutionText({ kind: 'retired' }, byId), 'No longer applicable');
    assert.match(resolutionText({ kind: 'superseded', supersededBy: 'gone' }, byId), /no longer on this contract/);
  });

  test('replacement choices are active assumptions only, never the assumption itself, and long text is shortened', () => {
    const long = 'x'.repeat(200);
    const opts = replacementOptions([
      { id: 'a-1', text: 'self', status: 'invalidated' }, { id: 'a-2', text: 'current', status: 'current' }, { id: 'a-3', text: 'review', status: 'needs-revalidation' },
      { id: 'a-4', text: 'closed', status: 'invalidated', resolution: {} }, { id: 'a-5', text: 'no longer true', status: 'invalidated' }, { id: 'a-6', text: long, status: 'unverifiable' },
    ], 'a-1');
    assert.deepEqual(opts.map((o) => o.value), ['a-2', 'a-3', 'a-6']);
    assert.ok(opts[2]!.label.length <= 80 && opts[2]!.label.endsWith('…'));
    assert.deepEqual(replacementOptions([{ id: 'a-1', text: 's', status: 'invalidated' }], 'a-1'), []);
  });

  test('resolve copy: both choices are housekeeping, the intro says resolving does not prove correctness', () => {
    assert.deepEqual(Object.keys(RESOLUTION_COPY).sort(), ['retired', 'superseded']);
    assert.notEqual(RESOLUTION_COPY.superseded.button, RESOLUTION_COPY.retired.button);
    assert.match(RESOLVE_INTRO, /does not prove the implementation is correct/);
    assert.ok(NO_REPLACEMENT_HELP.length > 0);
  });

  test('history wording and new error codes have their own text and a specific title', () => {
    assert.equal(ACTION_TEXT.superseded, 'Marked superseded');
    assert.equal(ACTION_TEXT.retired, 'Marked retired');
    for (const code of ['not-invalidated', 'already-resolved', 'bad-replacement', 'too-many-total', 'too-many-assumptions']) {
      assert.ok(ERROR_CODES.includes(code), code);
      assert.notEqual(errorTitle(code), 'Something went wrong', code);
      assert.notEqual(errorText(code), errorText('unknown-code'), code);
    }
  });

  test('new copy has no "please" or "sorry"', () => {
    const copy = [RESOLVE_INTRO, NO_REPLACEMENT_HELP, ...Object.values(RESOLUTION_COPY).flatMap((c) => Object.values(c)), errorText('bad-replacement'), errorText('already-resolved'), errorText('not-invalidated'), errorText('too-many-total')];
    for (const text of copy) assert.doesNotMatch(text, /please|sorry/i);
  });
});
