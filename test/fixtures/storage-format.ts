// Realistic fixtures, ported unchanged from spikes/spike4/fixtures.mjs (only types added).
// A synthetic, non-confidential spec page written in Confluence Cloud
// storage format (layouts, structured macros, ADF extension, task list, table, links,
// user mention, date, image). Hand-written from the documented storage format; NOT
// pulled from a live site. Account IDs, macro IDs and UUIDs are fake.

export type AnchorName = 'overview' | 'window' | 'methods' | 'api' | 'approvals' | 'eu' | 'glossary';

export interface Scenario {
  id: string;
  kind: 'noise' | 'change' | 'structure';
  anchor: AnchorName;
  expected: 'unchanged' | 'changed' | 'relocated' | 'anchor-lost';
  name: string;
  mutate: (body: string) => string;
}

// Sections of V1 in document order; tests pick anchors by this order.
export const SECTION_ORDER: AnchorName[] = ['overview', 'window', 'methods', 'api', 'approvals', 'eu', 'glossary'];

export const V1 = `<ac:layout>
<ac:layout-section ac:type="fixed-width" ac:breakout-mode="default">
<ac:layout-cell>
<h1 ac:local-id="h-overview">Overview</h1>
<p>This page specifies refund rules for the <ac:link><ri:page ri:space-key="PAY" ri:content-title="Checkout Service" /></ac:link>. Owner: <ac:link><ri:user ri:account-id="000000:test-user-0001" /></ac:link>.</p>
<p>Status: <ac:structured-macro ac:name="status" ac:schema-version="1" ac:macro-id="a1b2c3d4-0001"><ac:parameter ac:name="title">APPROVED</ac:parameter><ac:parameter ac:name="colour">Green</ac:parameter></ac:structured-macro></p>
</ac:layout-cell>
</ac:layout-section>
<ac:layout-section ac:type="two_equal" ac:breakout-mode="default">
<ac:layout-cell>
<h2 ac:local-id="h-window">Refund window</h2>
<ac:structured-macro ac:name="info" ac:schema-version="1" ac:macro-id="a1b2c3d4-0002"><ac:parameter ac:name="title">Rule</ac:parameter><ac:rich-text-body><p>Customers can request a refund within <strong>30&nbsp;days</strong> of delivery. The customer&rsquo;s receipt is required.</p></ac:rich-text-body></ac:structured-macro>
<p>Effective from <time datetime="2027-01-15" />.</p>
</ac:layout-cell>
<ac:layout-cell>
<h2 ac:local-id="h-methods">Refund methods</h2>
<table data-layout="default" ac:local-id="t-1"><colgroup><col style="width: 226.0px;" /><col style="width: 226.0px;" /></colgroup><tbody>
<tr><th><p><strong>Payment method</strong></p></th><th><p><strong>Refund to</strong></p></th></tr>
<tr><td><p>Card</p></td><td><p>Original card</p></td></tr>
<tr><td><p>Gift card</p></td><td><p>Store credit</p></td></tr>
</tbody></table>
</ac:layout-cell>
</ac:layout-section>
<ac:layout-section ac:type="fixed-width" ac:breakout-mode="default">
<ac:layout-cell>
<h2 ac:local-id="h-api">API contract</h2>
<p>Endpoint used by the checkout service:</p>
<ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="a1b2c3d4-0003"><ac:parameter ac:name="language">json</ac:parameter><ac:plain-text-body><![CDATA[POST /v1/refunds
{ "orderId": "string", "reason": "damaged|late|other", "maxAmount": 500 }]]></ac:plain-text-body></ac:structured-macro>
<p>Tracked in <ac:structured-macro ac:name="jira" ac:schema-version="1" ac:macro-id="a1b2c3d4-0004"><ac:parameter ac:name="server">System Jira</ac:parameter><ac:parameter ac:name="serverId">00000000-0000-0000-0000-000000000000</ac:parameter><ac:parameter ac:name="key">PAY-101</ac:parameter></ac:structured-macro>.</p>
<h2 ac:local-id="h-approvals">Approvals</h2>
<ac:task-list>
<ac:task><ac:task-id>1</ac:task-id><ac:task-uuid>4f2a-0001</ac:task-uuid><ac:task-status>incomplete</ac:task-status><ac:task-body>Legal sign-off on 30-day window</ac:task-body></ac:task>
<ac:task><ac:task-id>2</ac:task-id><ac:task-uuid>4f2a-0002</ac:task-uuid><ac:task-status>complete</ac:task-status><ac:task-body>Finance review</ac:task-body></ac:task>
</ac:task-list>
<ac:structured-macro ac:name="expand" ac:schema-version="1" ac:macro-id="a1b2c3d4-0005"><ac:parameter ac:name="title">Regional overrides</ac:parameter><ac:rich-text-body>
<h3 ac:local-id="h-eu">EU</h3>
<p>EU customers get a 14-day withdrawal right in addition to the refund window.</p>
</ac:rich-text-body></ac:structured-macro>
<ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">note</ac:adf-attribute><ac:adf-content><p>Refunds over 500 EUR need manager approval.</p></ac:adf-content></ac:adf-node><ac:adf-fallback><div class="panel"><p>Refunds over 500 EUR need manager approval.</p></div></ac:adf-fallback></ac:adf-extension>
<p>See diagram: <ac:image ac:width="400"><ri:attachment ri:filename="refund-flow-v1.png" /></ac:image></p>
<h2 ac:local-id="h-glossary"><ac:structured-macro ac:name="anchor" ac:schema-version="1" ac:macro-id="a1b2c3d4-0006"><ac:parameter ac:name="">glossary</ac:parameter></ac:structured-macro>Glossary</h2>
<p>Delivery date: date the carrier marks the order delivered.</p>
</ac:layout-cell>
</ac:layout-section>
</ac:layout>`;


const r = (from: string, to: string) => (b: string): string => {
  if (!b.includes(from)) throw new Error(`fixture mutation target missing: ${from.slice(0, 60)}`);
  return b.replace(from, to);
};

// expected: what a correct anchoring algorithm must return for that anchor.
export const SCENARIOS: Scenario[] = [
  // ---- Noise: editor/markup churn, must NOT flag ----
  { id: 'N1', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'All macro-ids regenerated',
    mutate: (b) => b.replaceAll('a1b2c3d4-', 'ffee9900-') },
  { id: 'N2', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Inline comment added on "30 days"',
    mutate: r('<strong>30&nbsp;days</strong>', '<ac:inline-comment-marker ac:ref="c0ffee-01"><strong>30&nbsp;days</strong></ac:inline-comment-marker>') },
  { id: 'N3', kind: 'noise', anchor: 'methods', expected: 'unchanged', name: 'Table resized + local-ids changed',
    mutate: (b) => b.replaceAll('226.0px', '310.0px').replace('data-layout="default"', 'data-layout="wide"').replaceAll('ac:local-id="h-', 'ac:local-id="x-') },
  { id: 'N4', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Entity re-encoding (&nbsp; / &rsquo;)',
    mutate: (b) => b.replace('30&nbsp;days', '30 days').replace('customer&rsquo;s', 'customer’s') },
  { id: 'N5', kind: 'noise', anchor: 'approvals', expected: 'unchanged', name: 'Task UUIDs regenerated',
    mutate: (b) => b.replace('4f2a-0001', '9c1d-7777').replace('4f2a-0002', '9c1d-8888') },
  { id: 'N6', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Anchor macro added to heading',
    mutate: r('<h2 ac:local-id="h-window">Refund window</h2>', '<h2 ac:local-id="h-window"><ac:structured-macro ac:name="anchor" ac:schema-version="1" ac:macro-id="z-1"><ac:parameter ac:name="">window</ac:parameter></ac:structured-macro>Refund window</h2>') },
  { id: 'N7', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Edit in the other layout column',
    mutate: r('Store credit', 'Original gift card') },
  { id: 'N8', kind: 'noise', anchor: 'eu', expected: 'unchanged', name: 'Edit after expand closes (panel)',
    mutate: (b) => b.replaceAll('over 500 EUR', 'over 1000 EUR') },
  { id: 'N9', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Colour + italic formatting',
    mutate: r('of delivery.', '<span style="color: rgb(191,38,0);"><em>of delivery.</em></span>') },
  { id: 'N10', kind: 'noise', anchor: 'window', expected: 'unchanged', name: 'Two layout columns merged to one',
    mutate: (b) => b.replace('ac:type="two_equal"', 'ac:type="single"').replace('</ac:layout-cell>\n<ac:layout-cell>\n<h2 ac:local-id="h-methods">', '\n<h2 ac:local-id="h-methods">') },

  // ---- Real changes: MUST flag ----
  { id: 'C1', kind: 'change', anchor: 'window', expected: 'changed', name: 'Text in info macro: 30 -> 14 days',
    mutate: r('30&nbsp;days', '14&nbsp;days') },
  { id: 'C2', kind: 'change', anchor: 'overview', expected: 'changed', name: 'Status macro APPROVED -> DRAFT',
    mutate: (b) => b.replace('>APPROVED<', '>DRAFT<').replace('>Green<', '>Yellow<') },
  { id: 'C3', kind: 'change', anchor: 'api', expected: 'changed', name: 'Code macro CDATA maxAmount 500 -> 1000',
    mutate: r('"maxAmount": 500', '"maxAmount": 1000') },
  { id: 'C4', kind: 'change', anchor: 'api', expected: 'changed', name: 'Jira macro key PAY-101 -> PAY-202',
    mutate: r('PAY-101', 'PAY-202') },
  { id: 'C5', kind: 'change', anchor: 'methods', expected: 'changed', name: 'Table cell value',
    mutate: r('Store credit', 'Original gift card') },
  { id: 'C6', kind: 'change', anchor: 'approvals', expected: 'changed', name: 'Task ticked (incomplete -> complete)',
    mutate: r('<ac:task-status>incomplete</ac:task-status>', '<ac:task-status>complete</ac:task-status>') },
  { id: 'C7', kind: 'change', anchor: 'window', expected: 'changed', name: 'Date attribute only: effective date',
    mutate: r('datetime="2027-01-15"', 'datetime="2027-03-01"') },
  { id: 'C8', kind: 'change', anchor: 'overview', expected: 'changed', name: 'Page link target (attribute only)',
    mutate: r('ri:content-title="Checkout Service"', 'ri:content-title="Billing Service"') },
  { id: 'C9', kind: 'change', anchor: 'overview', expected: 'changed', name: 'User mention changed (attribute only)',
    mutate: r('test-user-0001', 'test-user-0002') },
  { id: 'C10', kind: 'change', anchor: 'eu', expected: 'changed', name: 'Text inside expand macro',
    mutate: r('14-day withdrawal', '30-day withdrawal') },
  { id: 'C11', kind: 'change', anchor: 'approvals', expected: 'changed', name: 'ADF note panel 500 -> 1000 EUR',
    mutate: (b) => b.replaceAll('over 500 EUR', 'over 1000 EUR') },
  { id: 'C12', kind: 'change', anchor: 'approvals', expected: 'changed', name: 'Image swapped (attribute only)',
    mutate: r('refund-flow-v1.png', 'refund-flow-v2.png') },

  // ---- Structure ----
  { id: 'S1', kind: 'structure', anchor: 'window', expected: 'relocated', name: 'Heading renamed, content same',
    mutate: r('>Refund window</h2>', '>Refund period</h2>') },
  { id: 'S2', kind: 'structure', anchor: 'glossary', expected: 'anchor-lost', name: 'Section deleted',
    mutate: (b) => b.replace(/<h2 ac:local-id="h-glossary">[\s\S]*?delivered\.<\/p>\n/, '') },
  { id: 'S3', kind: 'structure', anchor: 'approvals', expected: 'unchanged', name: 'Section moved above API contract',
    mutate: (b) => {
      const start = b.indexOf('<h2 ac:local-id="h-approvals">');
      const end = b.indexOf('<h2 ac:local-id="h-glossary">');
      const block = b.slice(start, end);
      const rest = b.slice(0, start) + b.slice(end);
      const at = rest.indexOf('<h2 ac:local-id="h-api">');
      return rest.slice(0, at) + block + rest.slice(at);
    } },
];
