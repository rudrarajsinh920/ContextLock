// Rovo action `get-context-contract-status` (read-only, actionVerb GET). Also the tool for rovo:mcp, once that module is added (docs/rovo-mcp.manifest-snippet.yml).
// Security boundary, per the Forge action docs: inputs are produced by an LLM from the conversation,
// so they choose WHICH issue to look at but never decide access. Access is decided by getStatus:
// a Jira GET as the invoking user, then a per-page read check. The handler only checks that a user is
// present in the invocation context; asUser()/authorize() act as that user. Responses carry fixed error codes; only the error class name is logged.
// UNVERIFIED live: asUser()/authorize() inside an action.
import { getContextContractStatus, type IssueScope } from '../contract/agent';
import type { Deps } from '../contract/service';
import { ACCOUNT_ID, BadRequest, obj, str } from './resolvers';

const ISSUE_KEY_OR_ID = /^(?:\d{1,20}|[A-Z][A-Z0-9_]{0,254}-\d{1,20})$/;

/**
 * Jira keys are upper case ASCII. Trim and upper-case so "pay-123" works. Non-ASCII is rejected first: toUpperCase would
 * otherwise turn letters such as dotless i or long s into ASCII and silently read a different issue. The result is format-checked.
 */
function normalized(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length > 1000 || /[^\x00-\x7F]/.test(v)) throw new BadRequest();
  return str({ [name]: v.trim().toUpperCase() }, name, 276, ISSUE_KEY_OR_ID);
}

/** Only a missing, null or empty-string input is absent. Anything else the model sent must be a valid key; it is never replaced. */
const absent = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Which issue to read. Deterministic precedence:
 *  1. A non-empty `issueKey` input is used, after trim and upper-casing (ASCII only). If it is malformed the call is rejected;
 *     it never falls back to the viewed issue, because the user asked about something specific.
 *  2. Otherwise the issue being viewed (payload.context.jira.issueKey), which the platform sets, not the model.
 * Empty and null inputs count as absent (a model often fills optional inputs with ""); a whitespace-only input does not, and is rejected. Authorization is not decided here:
 * an issue the user cannot see is rejected by getStatus, again with no fallback.
 * When both are present and differ, the answer reports the viewed issue so the user can tell which issue it is about.
 */
export function issueOf(payload: unknown): { key: string; scope: IssueScope } {
  const p = obj(payload);
  const jira = p['context'] === undefined ? undefined : obj(p['context'])['jira'];
  const viewedRaw = jira === undefined ? undefined : obj(jira)['issueKey'];
  if (!absent(p['issueKey'])) {
    const key = normalized(p['issueKey'], 'issueKey');
    // The viewed issue only annotates the answer here, so a malformed platform value is ignored rather than failing an otherwise valid request.
    let viewed: string | undefined;
    try { viewed = absent(viewedRaw) ? undefined : normalized(viewedRaw, 'issueKey'); } catch { viewed = undefined; }
    return { key, scope: viewed !== undefined && viewed !== key ? { source: 'requested', viewedIssueKey: viewed } : { source: 'requested' } };
  }
  if (absent(viewedRaw)) throw new BadRequest();
  return { key: normalized(viewedRaw, 'issueKey'), scope: { source: 'viewed-issue' } };
}

export function contextStatusAction(makeDeps: () => Deps) {
  return async (payload: unknown, context: unknown) => {
    try {
      // Forge function context: the invoking user is context.principal.accountId (function-reference/arguments).
      str(obj(obj(context)['principal']), 'accountId', 128, ACCOUNT_ID); // a user must be invoking; never anonymous or app-only
      const { key, scope } = issueOf(payload);
      return await getContextContractStatus(makeDeps(), key, scope);
    } catch (err) {
      if (err instanceof BadRequest) return { ok: false, error: 'bad-request' } as const;
      console.error('contextlock action failed:', err instanceof Error ? err.name : typeof err);
      return { ok: false, error: 'internal-error' } as const;
    }
  };
}
