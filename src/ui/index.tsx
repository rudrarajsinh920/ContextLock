// Jira issue panel (UI Kit). Renders what the resolvers return and nothing else: every permission
// decision and redaction happens in the backend, so this file only lays out already-filtered data.
// Wording, status colors and the diff layout live in view-model.ts, which is unit-tested.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, EmptyState, Heading, Inline, Label, Link, LoadingButton, Lozenge, Modal, ModalBody, ModalFooter,
  ModalHeader, ModalTitle, ModalTransition, RadioGroup, SectionMessage, Select, Spinner, Stack, Tab, TabList, TabPanel,
  Tabs, Text, TextArea, Textfield, Tooltip, User, xcss,
} from '@forge/react';
import { call } from './bridge';
import type { ResolutionKind } from '../contract/model';
import type { AssumptionView, AuditEventView, StatusView } from '../contract/service';
import {
  absoluteTime, ACTION_TEXT, attentionText, charsLeft, checkedText, clockTime, DECISION, diffSummary, diffView, errorText, errorTitle,
  groupAssumptions, historyRows, isStaleDecision, MAX_REASON_LENGTH, MAX_TEXT_LENGTH, NO_REPLACEMENT_HELP, pageHref, REASON_TEXT, REPLACEMENT_HELP,
  relativeTime, replacementOptions, RESOLUTION_COPY, resolutionLozenge, resolutionText, RESOLVE_INTRO, sectionText, STATUS, staleDecisionNotice, UNVERIFIABLE_TEXT,
  WHOLE_PAGE_HELP, type Decision,
} from './view-model';

type SectionOption = { label: string; value: string };
type SectionList = { pageId: string; title: string; version: number; sections: { key: string; occurrence: number; title: string }[] };

const rowStyle = xcss({ borderBottomWidth: 'border.width', borderBottomStyle: 'solid', borderBottomColor: 'color.border', paddingBlock: 'space.150' });
const evidenceStyle = xcss({ borderRadius: 'border.radius', padding: 'space.150', backgroundColor: 'color.background.neutral.subtle', borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border' });

const WHOLE_PAGE = '\u0000whole-page';
const sectionValue = (key: string, occurrence: number) => JSON.stringify([key, occurrence]);

function Problem({ code, onRetry }: { code: string; onRetry?: () => void }) {
  return (
    <SectionMessage appearance="error" title={errorTitle(code)}>
      <Stack space="space.100">
        <Text>{errorText(code)}</Text>
        {onRetry ? <Inline><Button onClick={onRetry}>Reload</Button></Inline> : null}
      </Stack>
    </SectionMessage>
  );
}

/** Before/after evidence. Removed words are struck through, added words are bold: not color alone. */
function Evidence({ a }: { a: AssumptionView }) {
  const p = a.pending;
  if (!p) return null;
  const view = p.diff ? diffView(p.diff) : null;
  const summary = p.diff ? diffSummary(p.diff) : null;
  const href = a.pageId !== undefined ? pageHref(a.pageId) : null;
  return (
    <Box xcss={evidenceStyle}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text as="span" weight="semibold">{REASON_TEXT[p.reason]}</Text>
          {a.pageVersion !== undefined ? <Text as="span" size="small" color="color.text.subtle">Version {a.pageVersion} to {p.observedVersion}</Text> : null}
        </Inline>
        {summary ? <Text size="small">{summary}</Text> : null}
        {view ? (
          <Text>
            {view.segments.map((s, i) => s.kind === 'removed'
              ? <Text key={i} as="strike" color="color.text.danger">{s.text} </Text>
              : s.kind === 'added'
                ? <Text key={i} as="strong" color="color.text.success">{s.text} </Text>
                : <Text key={i} as="span">{s.text} </Text>)}
          </Text>
        ) : null}
        {view ? <Text size="small" color="color.text.subtlest">Struck-through words were removed. Bold words were added.</Text> : null}
        {view?.note ? <Text size="small" color="color.text.subtle">{view.note}</Text> : null}
        {p.suggestion ? <Text size="small" color="color.text.subtle">A likely new location was found. Confirming accepts it.</Text> : null}
        {href ? <Text size="small"><Link href={href} openNewTab>Open page</Link></Text> : null}
      </Stack>
    </Box>
  );
}

function AssumptionRow({ a, byId, onReview, onResolve }: {
  a: AssumptionView; byId: ReadonlyMap<string, string>; onReview: (a: AssumptionView) => void; onResolve: (a: AssumptionView) => void;
}) {
  // A resolved assumption is still invalidated underneath; the row shows the closed-out decision, in neutral.
  const s = a.resolution ? resolutionLozenge(a.resolution.kind) : STATUS[a.status];
  const href = a.pageId !== undefined ? pageHref(a.pageId) : null;
  const pageName = a.pageTitle ?? `Page ${a.pageId}`;
  return (
    <Box xcss={rowStyle}>
      <Stack space="space.100">
        {/* Status on its own line, so a long statement can never squeeze it. */}
        <Inline><Lozenge appearance={s.appearance} isBold={s.isBold} maxWidth={240}>{s.label}</Lozenge></Inline>
        <Text weight="medium">{a.text}</Text>
        {a.resolution ? (
          <Stack space="space.050">
            <Text size="small">{resolutionText(a.resolution, byId)}</Text>
            <Tooltip content={absoluteTime(a.resolution.at)}><Text size="small" color="color.text.subtlest">{`Resolved ${relativeTime(a.resolution.at, Date.now()) ?? ''}`.trim()}</Text></Tooltip>
          </Stack>
        ) : null}
        {a.redacted
          ? <Text size="small" color="color.text.subtle">You cannot read this source page, so its details are hidden.</Text>
          : (
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text as="span" size="small">{href ? <Link href={href} openNewTab>{pageName}</Link> : pageName}</Text>
              <Text as="span" size="small" color="color.text.subtle">{sectionText(a.sectionKey)}</Text>
              {a.pageVersion !== undefined ? <Text as="span" size="small" color="color.text.subtle">Checked at version {a.pageVersion}</Text> : null}
            </Inline>
          )}
        {a.unverifiableReason && !a.redacted ? <Text size="small">{UNVERIFIABLE_TEXT[a.unverifiableReason]}</Text> : null}
        {checkedText(a.sourceCheckedAt)
          ? <Tooltip content={absoluteTime(a.sourceCheckedAt)}><Text size="small" color="color.text.subtlest">{checkedText(a.sourceCheckedAt)}</Text></Tooltip>
          : null}
        {a.followUpIssueKey ? <Text size="small">Follow-up: {a.followUpIssueKey}</Text> : null}
        <Evidence a={a} />
        {a.status === 'needs-revalidation' && !a.redacted
          ? <Inline><Button appearance="primary" onClick={() => onReview(a)}>Review change</Button></Inline>
          : a.status !== 'invalidated' && !a.redacted
            ? <Inline><Button appearance="subtle" spacing="compact" onClick={() => onReview(a)}>Mark no longer true</Button></Inline>
            // Resolving reads nothing from the source, so it is offered even when the source is hidden from this viewer.
            : a.status === 'invalidated' && !a.resolution
              ? <Inline><Button appearance="subtle" spacing="compact" onClick={() => onResolve(a)}>Resolve</Button></Inline>
              : null}
      </Stack>
    </Box>
  );
}

/** Modal props. On a stale revision the panel reloads, so the next attempt uses the new revision. */
type ModalProps = { rev: number; onClose: () => void; onDone: () => void; onStale: () => void };

function PinModal({ rev, onClose, onDone, onStale }: ModalProps) {
  const [pageRef, setPageRef] = useState('');
  const [list, setList] = useState<SectionList | null>(null);
  const [section, setSection] = useState<SectionOption | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<'load' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the latest load may set the list, and editing the link cancels it: an old reply must never
  // leave sections of a different page selectable.
  const loadSeq = useRef(0);

  const load = async () => {
    const mine = ++loadSeq.current;
    setBusy('load'); setError(null); setList(null); setSection(null);
    const r = await call<SectionList>('listSections', { pageRef });
    if (mine !== loadSeq.current) return;
    setBusy(null);
    if (r.ok) setList(r.value); else setError(r.error);
  };
  const editRef = (value: string) => {
    loadSeq.current++;
    setPageRef(value); setList(null); setSection(null);
    if (busy === 'load') setBusy(null);
  };
  const save = async () => {
    if (!list || !section || busy) return;
    setBusy('save'); setError(null);
    const target = section.value === WHOLE_PAGE ? {} : (([key, occurrence]: [string, number]) => ({ sectionKey: key, occurrence }))(JSON.parse(section.value));
    const r = await call<{ rev: number }>('addAssumption', { expectedRev: rev, text, pageId: list.pageId, ...target });
    setBusy(null);
    if (r.ok) { onDone(); return; }
    setError(r.error);
    if (r.error === 'stale-revision') onStale();
  };
  const options: SectionOption[] = list
    ? [{ label: 'Whole page', value: WHOLE_PAGE }, ...list.sections.map((s) => ({ label: s.occurrence > 1 ? `${s.title} (${s.occurrence})` : s.title, value: sectionValue(s.key, s.occurrence) }))]
    : [];

  return (
    <Modal onClose={onClose} label="Pin an assumption">
      <ModalHeader><ModalTitle>Pin an assumption</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          {error ? <Problem code={error} /> : null}
          <Stack space="space.050">
            <Label labelFor="cl-page">1. Confluence page</Label>
            <Inline space="space.100" alignBlock="center">
              <Box xcss={xcss({ flexGrow: 1 })}>
                <Textfield id="cl-page" autoFocus value={pageRef} placeholder="Paste a page link or page ID" onChange={(e) => editRef(e.target.value)} />
              </Box>
              <LoadingButton isLoading={busy === 'load'} isDisabled={!pageRef.trim()} onClick={load}>Load sections</LoadingButton>
            </Inline>
          </Stack>
          {list ? (
            <Stack space="space.050">
              <Label labelFor="cl-section">2. Section of "{list.title}"</Label>
              <Select inputId="cl-section" options={options} value={section} onChange={(v: SectionOption | null) => setSection(v)} placeholder="Choose the section this work relies on" />
              {section?.value === WHOLE_PAGE ? <Text size="small" color="color.text.subtle">{WHOLE_PAGE_HELP}</Text> : null}
            </Stack>
          ) : null}
          <Stack space="space.050">
            <Label labelFor="cl-text">3. Assumption</Label>
            <TextArea id="cl-text" value={text} maxLength={MAX_TEXT_LENGTH} placeholder="What must stay true for this issue, e.g. Refunds are allowed for 30 days" onChange={(e) => setText(e.target.value)} />
            <Text size="small" color="color.text.subtle">{charsLeft(text, MAX_TEXT_LENGTH)}</Text>
          </Stack>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isLoading={busy === 'save'} isDisabled={busy !== null || !section || !text.trim()} onClick={save}>Pin assumption</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

function ReviewModal({ a, rev, onClose, onDone, onStale }: ModalProps & { a: AssumptionView }) {
  // `a` and `rev` are both captured when the dialog opened (see App). The evidence id belongs to the same snapshot,
  // so the decision is always about the evidence on screen, never about a newer one.
  // A changed assumption offers both decisions, with none chosen so the destructive one is never the default.
  // Any other assumption can only be marked no longer true, so there is nothing to choose.
  const canConfirm = a.status === 'needs-revalidation';
  const title = canConfirm ? 'Review change' : 'Mark assumption no longer true';
  const [decision, setDecision] = useState<Decision | null>(canConfirm ? null : 'invalidated');
  const [reason, setReason] = useState('');
  const [followUp, setFollowUp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // State updates are asynchronous: a ref stops a fast double click from sending the decision twice.
  const inFlight = useRef(false);

  const submit = async () => {
    if (inFlight.current || busy || !decision) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try {
      const r = await call<{ rev: number }>('revalidate', {
        expectedRev: rev, assumptionId: a.id, decision, reason,
        ...(decision === 'still-valid' && a.pending?.evidenceId ? { evidenceId: a.pending.evidenceId } : {}),
        ...(decision === 'invalidated' && followUp.trim() ? { followUpIssueKey: followUp.trim() } : {}),
      });
      if (r.ok) { onDone(); return; }
      if (isStaleDecision(r.error)) { onStale(); return; }
      setError(r.error);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const chosen = decision ? DECISION[decision] : null;

  return (
    <Modal onClose={onClose} label={title} width="large">
      <ModalHeader><ModalTitle>{title}</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          {error ? <Problem code={error} /> : null}
          <Text weight="medium">{a.text}</Text>
          <Evidence a={a} />
          {canConfirm ? (
            <Stack space="space.050">
              <Label id="cl-decision-label" labelFor="cl-decision">Decision</Label>
              <RadioGroup
                name="cl-decision"
                aria-labelledby="cl-decision-label"
                value={decision ?? ''}
                options={(Object.keys(DECISION) as Decision[]).map((d) => ({ name: 'cl-decision', value: d, label: DECISION[d].option }))}
                onChange={(e) => { const v = e.target.value; if (v === 'still-valid' || v === 'invalidated') setDecision(v); }}
              />
            </Stack>
          ) : null}
          <Stack space="space.050">
            <Label labelFor="cl-reason">Reason (shown in History)</Label>
            <TextArea id="cl-reason" value={reason} maxLength={MAX_REASON_LENGTH} placeholder={chosen?.reasonPlaceholder ?? 'Why this decision is right, for the people who read the history'} onChange={(e) => setReason(e.target.value)} />
            <Text size="small" color="color.text.subtle">{charsLeft(reason, MAX_REASON_LENGTH)}</Text>
          </Stack>
          {decision === 'invalidated' ? (
            <Stack space="space.050">
              <Label labelFor="cl-follow">Follow-up issue (optional)</Label>
              <Textfield id="cl-follow" value={followUp} placeholder="PAY-123" onChange={(e) => setFollowUp(e.target.value)} />
            </Stack>
          ) : null}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance={chosen?.appearance ?? 'default'} isLoading={busy} isDisabled={busy || !decision || !reason.trim()} onClick={submit}>{chosen?.button ?? 'Choose a decision'}</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

type ReplacementOption = { label: string; value: string };

function ResolveModal({ a, all, rev, onClose, onDone, onStale }: ModalProps & { a: AssumptionView; all: AssumptionView[] }) {
  // Nothing is preselected. Both choices close out a decision that already exists, so neither is a danger button.
  const [kind, setKind] = useState<ResolutionKind | null>(null);
  const [replacement, setReplacement] = useState<ReplacementOption | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const options = replacementOptions(all, a.id);
  const ready = kind === 'retired' || (kind === 'superseded' && replacement !== null);
  const chosen = kind ? RESOLUTION_COPY[kind] : null;

  const submit = async () => {
    if (inFlight.current || busy || !kind || !ready) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try {
      const r = await call<{ rev: number }>('resolve', {
        expectedRev: rev, assumptionId: a.id, kind, reason,
        ...(kind === 'superseded' && replacement ? { supersededBy: replacement.value } : {}),
      });
      if (r.ok) { onDone(); return; }
      if (isStaleDecision(r.error)) { onStale(); return; }
      setError(r.error);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} label="Resolve assumption" width="medium">
      <ModalHeader><ModalTitle>Resolve assumption</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          {error ? <Problem code={error} /> : null}
          <Text weight="medium" maxLines={3}>{a.text}</Text>
          <Text size="small" color="color.text.subtle">{RESOLVE_INTRO}</Text>
          <Stack space="space.050">
            <Label id="cl-resolution-label" labelFor="cl-resolution">Resolution</Label>
            <RadioGroup
              name="cl-resolution"
              aria-labelledby="cl-resolution-label"
              value={kind ?? ''}
              options={(Object.keys(RESOLUTION_COPY) as ResolutionKind[]).map((k) => ({ name: 'cl-resolution', value: k, label: RESOLUTION_COPY[k].option }))}
              onChange={(e) => { const v = e.target.value; if (v === 'superseded' || v === 'retired') setKind(v); }}
            />
          </Stack>
          {kind === 'superseded' ? (
            options.length ? (
              <Stack space="space.050">
                <Label labelFor="cl-replacement">Replaced by</Label>
                <Select inputId="cl-replacement" options={options} value={replacement} onChange={(v: ReplacementOption | null) => setReplacement(v)} placeholder="Choose the assumption that replaces it" />
                <Text size="small" color="color.text.subtle">{REPLACEMENT_HELP}</Text>
              </Stack>
            ) : <Text size="small" color="color.text.subtle">{NO_REPLACEMENT_HELP}</Text>
          ) : null}
          <Stack space="space.050">
            <Label labelFor="cl-resolve-reason">Reason (shown in History)</Label>
            <TextArea id="cl-resolve-reason" value={reason} maxLength={MAX_REASON_LENGTH} placeholder={chosen?.reasonPlaceholder ?? 'Why this assumption is being closed out'} onChange={(e) => setReason(e.target.value)} />
            <Text size="small" color="color.text.subtle">{charsLeft(reason, MAX_REASON_LENGTH)}</Text>
          </Stack>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isLoading={busy} isDisabled={busy || !ready || !reason.trim()} onClick={submit}>{chosen?.button ?? 'Choose a resolution'}</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

function History() {
  const [events, setEvents] = useState<AuditEventView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null); setEvents(null);
    const r = await call<{ events: AuditEventView[] }>('getHistory');
    if (r.ok) setEvents(r.value.events); else setError(r.error);
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (error) return <Problem code={error} onRetry={load} />;
  if (!events) return <Spinner label="Loading history" />;
  if (!events.length) return <Text color="color.text.subtle">Nothing has happened on this contract yet.</Text>;
  return (
    <Stack space="space.200">
      {historyRows(events, Date.now()).map((d, i) => (
        <Stack key={`${i}-${d.day}`}>
          <Heading as="h3" size="xsmall">{d.day}</Heading>
          {d.rows.map(({ event: e, count }) => (
            <Box key={e.id} xcss={rowStyle}>
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  {/* Text inside an Inline is always as="span": the default <p> picks up a sibling margin from the host page and sits lower than its neighbours. */}
                  {e.actor.kind === 'user' ? <User accountId={e.actor.accountId} /> : <Text as="span" weight="medium">ContextLock</Text>}
                  <Text as="span">{ACTION_TEXT[e.action]}{count > 1 ? ` (${count} times)` : ''}</Text>
                  {/* The day heading gives the date, so rows show the clock time; the tooltip has both. */}
                  <Tooltip content={absoluteTime(e.at)}><Text as="span" size="small" color="color.text.subtlest">{clockTime(e.at)}</Text></Tooltip>
                </Inline>
                <Text size="small" maxLines={2}>{e.assumptionText ?? 'An assumption no longer on this contract'}</Text>
                {e.action === 'superseded' ? <Text size="small" color="color.text.subtle" maxLines={2}>{e.relatedText !== undefined ? `Replaced by: ${e.relatedText}` : 'Replaced by an assumption that is no longer on this contract'}</Text> : null}
                {e.toVersion !== undefined ? <Text size="small" color="color.text.subtle">{e.fromVersion !== undefined ? `Version ${e.fromVersion} to ${e.toVersion}` : `Version ${e.toVersion}`}</Text> : null}
                {e.reason ? <Text size="small">{e.reason}</Text> : null}
                {e.redacted ? <Text size="small" color="color.text.subtlest">Source details hidden.</Text> : null}
              </Stack>
            </Box>
          ))}
        </Stack>
      ))}
    </Stack>
  );
}

function App() {
  const [panel, setPanel] = useState<StatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Review and Resolve keep the revision (and the replacement list) they were opened with. Reading panel.rev when the
  // dialog renders would pair an old snapshot with a refreshed revision, which is exactly what must never happen.
  const [modal, setModal] = useState<{ kind: 'pin' } | { kind: 'review'; a: AssumptionView; rev: number } | { kind: 'resolve'; a: AssumptionView; rev: number; all: AssumptionView[] } | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [tab, setTab] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  // Only the latest request may update the panel: a slow older reply must not overwrite a newer one.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    const r = await call<StatusView>('getPanel');
    if (mine !== seq.current) return;
    if (r.ok) setPanel(r.value); else setError(r.error);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const done = (message: string) => { setModal(null); setStale(null); setNotice(message); void load(); };
  const closeStale = (kind: 'review' | 'resolve') => { setModal(null); setNotice(null); setStale(staleDecisionNotice(kind)); void load(); };

  if (error && !panel) return <Problem code={error} onRetry={load} />;
  if (!panel) return <Spinner label="Loading ContextLock" />;
  const s = STATUS[panel.status];
  const attention = attentionText(panel.assumptions);
  const groups = groupAssumptions(panel.assumptions);
  const review = (x: AssumptionView) => { setNotice(null); setStale(null); setModal({ kind: 'review', a: x, rev: panel.rev }); };
  const resolveIt = (x: AssumptionView) => { setNotice(null); setStale(null); setModal({ kind: 'resolve', a: x, rev: panel.rev, all: panel.assumptions }); };
  const byId = new Map(panel.assumptions.map((x) => [x.id, x.text] as const));

  return (
    <Stack space="space.200">
      <Stack space="space.075">
        <Inline spread="space-between" alignBlock="center">
          <Inline space="space.100" alignBlock="center">
            <Heading size="small" as="h2">Context contract</Heading>
            <Lozenge appearance={s.appearance} isBold={s.isBold} maxWidth={240}>{s.label}</Lozenge>
          </Inline>
          {panel.assumptions.length ? <Button iconBefore="add" spacing="compact" onClick={() => { setNotice(null); setStale(null); setModal({ kind: 'pin' }); }}>Pin assumption</Button> : null}
        </Inline>
        {attention ? <Text weight="medium">{attention}</Text> : null}
        <Text color="color.text.subtle">{s.summary}</Text>
      </Stack>

      {error ? <Problem code={error} onRetry={load} /> : null}
      {notice ? <SectionMessage appearance="success"><Text>{notice}</Text></SectionMessage> : null}
      {stale ? <SectionMessage appearance="warning"><Text>{stale}</Text></SectionMessage> : null}

      <Tabs id="contextlock-tabs" selected={tab} onChange={setTab}>
        <TabList>
          <Tab>Assumptions ({panel.assumptions.length})</Tab>
          <Tab>History</Tab>
        </TabList>
        <TabPanel>
          <Box paddingBlockStart="space.100">
            {panel.assumptions.length ? (
              <Stack space="space.200">
                {groups.map((g) => (
                  <Stack key={g.id}>
                    {/* One group would only repeat the header lozenge, so it gets no heading. */}
                    {groups.length > 1 ? <Heading as="h3" size="xsmall">{g.heading} ({g.items.length})</Heading> : null}
                    {g.items.map((a) => <AssumptionRow key={a.id} a={a} byId={byId} onReview={review} onResolve={resolveIt} />)}
                  </Stack>
                ))}
              </Stack>
            ) : (
              <Stack space="space.100" alignInline="center">
                <EmptyState header="No assumptions pinned" description={STATUS.empty.summary} width="narrow" />
                <Button appearance="primary" onClick={() => setModal({ kind: 'pin' })}>Pin assumption</Button>
              </Stack>
            )}
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlockStart="space.100">{tab === 1 ? <History /> : null}</Box>
        </TabPanel>
      </Tabs>

      <Text size="small" color="color.text.subtlest">{panel.disclaimer}</Text>

      <ModalTransition>
        {modal?.kind === 'pin' ? <PinModal rev={panel.rev} onClose={() => setModal(null)} onDone={() => done('Assumption pinned.')} onStale={() => void load()} /> : null}
        {modal?.kind === 'review' ? <ReviewModal a={modal.a} rev={modal.rev} onClose={() => setModal(null)} onDone={() => done('Decision recorded.')} onStale={() => closeStale('review')} /> : null}
        {modal?.kind === 'resolve' ? <ResolveModal a={modal.a} all={modal.all} rev={modal.rev} onClose={() => setModal(null)} onDone={() => done('Assumption resolved.')} onStale={() => closeStale('resolve')} /> : null}
      </ModalTransition>
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
