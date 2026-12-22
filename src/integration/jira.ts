// Pure mapper at the Jira boundary: GET /rest/api/3/issue/{issueIdOrKey} -> IssueFetch.
// Source: Jira Cloud REST v3 "Get issue" (scope read:jira-work; 404 = not found or not viewable).
import type { IssueFetch, IssueSearch, IssueSummary } from './ports';

const ISSUE_ID = /^\d{1,20}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** fields=summary (a documented form): the response carries id and key; the app needs nothing else. */
export function issuePath(issueKeyOrId: string): string {
  if (!ISSUE_ID.test(issueKeyOrId) && !ISSUE_KEY.test(issueKeyOrId)) throw new Error(`invalid issue key or id: ${issueKeyOrId}`);
  return `/rest/api/3/issue/${issueKeyOrId}?fields=summary`;
}

export function mapIssueResponse(httpStatus: number, json: unknown): IssueFetch {
  if (httpStatus === 401 || httpStatus === 404) return { kind: 'unavailable', httpStatus };
  const body = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  const { id, key } = body;
  if (httpStatus !== 200 || typeof id !== 'string' || !ISSUE_ID.test(id) || typeof key !== 'string' || !ISSUE_KEY.test(key)) {
    return { kind: 'transient', httpStatus };
  }
  return { kind: 'issue', id, key };
}

/** Body for POST /rest/api/3/search/jql. Only the fields the dashboard shows are requested. */
export const SEARCH_PATH = '/rest/api/3/search/jql';
export const SEARCH_MAX = 100;
export function searchBody(jql: string): { jql: string; fields: string[]; maxResults: number } {
  return { jql, fields: ['summary', 'project', 'status'], maxResults: SEARCH_MAX };
}

const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

/** Pure mapper for the search response. A malformed issue is dropped, never guessed at; a malformed body is transient. */
export function mapSearchResponse(httpStatus: number, json: unknown): IssueSearch {
  if (httpStatus === 401 || httpStatus === 403) return { kind: 'unavailable', httpStatus };
  if (httpStatus === 400) return { kind: 'rejected', httpStatus };
  const body = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  if (httpStatus !== 200 || !Array.isArray(body['issues'])) return { kind: 'transient', httpStatus };
  const issues: IssueSummary[] = [];
  for (const raw of body['issues'] as unknown[]) {
    const i = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const f = typeof i['fields'] === 'object' && i['fields'] !== null ? (i['fields'] as Record<string, unknown>) : {};
    const id = i['id']; const key = i['key'];
    const project = str((f['project'] as Record<string, unknown> | undefined)?.['key'], 20);
    if (typeof id !== 'string' || !ISSUE_ID.test(id) || typeof key !== 'string' || !ISSUE_KEY.test(key) || project === undefined || !PROJECT_KEY.test(project)) continue;
    issues.push({ id, key, summary: str(f['summary'], 500) ?? '', project, jiraStatus: str((f['status'] as Record<string, unknown> | undefined)?.['name'], 100) ?? '' });
  }
  // A page that is not the last would silently hide issues. A batch is at most SEARCH_MAX ids, so this is a safety net.
  if (body['isLast'] === false || typeof body['nextPageToken'] === 'string') return { kind: 'transient', httpStatus };
  return { kind: 'ok', issues };
}
