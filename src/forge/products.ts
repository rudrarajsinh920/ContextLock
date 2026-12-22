// Forge implementations of the Confluence, Jira and permission ports (@forge/api).
// Failure handling is conservative: a network error or unreadable body is 'transient' (retry,
// never an answer), and a permission check that fails, throws or returns anything but true denies.
import { route } from '@forge/api';
import { mapPageResponse, mapPageTitles, pagePath, pageTitlesPath } from '../integration/confluence';
import { issuePath, mapIssueResponse, mapSearchResponse, searchBody } from '../integration/jira';
import type { ConfluencePort, JiraSearchPort, PermissionPort } from '../integration/ports';

interface Response { status: number; json(): Promise<unknown> }
interface Requester {
  requestConfluence(path: ReturnType<typeof route>): Promise<Response>;
  requestJira(path: ReturnType<typeof route>, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Response>;
}

/** The part of @forge/api these adapters use; `{ asApp, asUser, authorize }` from @forge/api satisfies it. */
export interface ForgeApi {
  asApp(): Requester;
  asUser(): Requester;
  authorize(): {
    onJiraIssue(issueId: string): { canEdit?: () => Promise<unknown> };
    onConfluenceContent(contentId: string): { canRead?: () => Promise<unknown> };
  };
}

async function readJson(res: Response): Promise<{ status: number; json: unknown }> {
  try {
    return { status: res.status, json: await res.json() };
  } catch {
    // A 404 or 403 body need not be JSON; the status alone decides those.
    return { status: res.status === 200 ? 0 : res.status, json: undefined };
  }
}

const READ_CHECK_CONCURRENCY = 10;

async function allowed(check: () => Promise<unknown> | undefined): Promise<boolean> {
  try {
    return (await check()) === true;
  } catch {
    return false;
  }
}

export function forgePorts(api: ForgeApi): { confluence: ConfluencePort; jira: JiraSearchPort; permissions: PermissionPort } {
  return {
    confluence: {
      async getPage(pageId, as) {
        pagePath(pageId); // throws on an invalid id before anything is sent
        const requester = as === 'app' ? api.asApp() : api.asUser();
        try {
          const { status, json } = await readJson(await requester.requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`));
          return mapPageResponse(pageId, status, json);
        } catch {
          return { kind: 'transient', pageId, httpStatus: 0 };
        }
      },
      async getPageTitles(pageIds) {
        const ids = [...new Set(pageIds)];
        if (!ids.length) return new Map();
        try {
          pageTitlesPath(ids); // throws on an invalid id before anything is sent
          const { status, json } = await readJson(await api.asUser().requestConfluence(route`/wiki/api/v2/pages?id=${ids.join(',')}&limit=250`));
          return mapPageTitles(status, json, ids);
        } catch {
          return new Map();
        }
      },
    },
    jira: {
      async getIssue(issueKeyOrId) {
        issuePath(issueKeyOrId); // throws on an invalid key or id
        try {
          const { status, json } = await readJson(await api.asUser().requestJira(route`/rest/api/3/issue/${issueKeyOrId}?fields=summary`));
          return mapIssueResponse(status, json);
        } catch {
          return { kind: 'transient', httpStatus: 0 };
        }
      },
      async searchIssues(jql) {
        try {
          const { status, json } = await readJson(await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(searchBody(jql)),
          }));
          return mapSearchResponse(status, json);
        } catch {
          return { kind: 'transient', httpStatus: 0 };
        }
      },
    },
    permissions: {
      canEditIssue: (issueId) => allowed(() => api.authorize().onJiraIssue(issueId).canEdit?.()),
      async readablePages(pageIds) {
        const unique = [...new Set(pageIds)];
        // Bounded: the dashboard can check hundreds of pages in one request. Same per-page check as before.
        const ok: boolean[] = new Array(unique.length).fill(false);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(READ_CHECK_CONCURRENCY, unique.length) }, async () => {
          while (next < unique.length) { const i = next++; ok[i] = await allowed(() => api.authorize().onConfluenceContent(unique[i]!).canRead?.()); }
        }));
        return new Set(unique.filter((_, i) => ok[i]));
      },
    },
  };
}
