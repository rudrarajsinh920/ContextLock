// Integration boundaries. The service depends only on these interfaces; the Forge adapters that
// implement them are written at scaffold time (they need @forge/api, which is not installed).
// Contracts below were checked against the Forge docs on 2026-12-04; live behavior is unverified.

export type PageStatus = 'current' | 'archived' | 'trashed' | 'deleted' | 'historical' | 'draft';

export type PageFetch =
  | { kind: 'page'; pageId: string; version: number; status: PageStatus; title: string; body: string }
  /** 401, 403 or 404. The v2 GET documents 404 for "not found OR no permission": the two are indistinguishable. */
  | { kind: 'unavailable'; pageId: string; httpStatus: number }
  /** 429, 5xx or an unexpected body: retry later, never treat as an answer. */
  | { kind: 'transient'; pageId: string; httpStatus: number };

/**
 * GET /wiki/api/v2/pages/{id}?body-format=storage (scope read:page:confluence).
 * 'app' = api.asApp() (events, daily reconcile); 'user' = api.asUser() (capture, re-anchor),
 * so a user can only anchor pages they can read.
 */
export interface ConfluencePort {
  getPage(pageId: string, as: 'app' | 'user'): Promise<PageFetch>;
  /**
   * GET /wiki/api/v2/pages?id=… as the user (scope read:page:confluence): titles of the pages the user
   * can view. Display only, so it never throws; any failure gives an empty map.
   */
  getPageTitles(pageIds: string[], as: 'user'): Promise<Map<string, string>>;
}

/**
 * Permission checks for the invoking user, via the Forge Authorize API
 * (https://developer.atlassian.com/platform/forge/runtime-reference/authorize-api/).
 */
export interface PermissionPort {
  /** authorize().onJiraIssue(issueId).canEdit() */
  canEditIssue(issueId: string): Promise<boolean>;
  /** authorize().onConfluenceContent(pageId).canRead() per page; returns the readable ids. */
  readablePages(pageIds: string[]): Promise<Set<string>>;
}

export type IssueFetch =
  | { kind: 'issue'; id: string; key: string }
  /** 401 or 404. Documented: 404 = "issue not found or the user does not have permission to view it". */
  | { kind: 'unavailable'; httpStatus: number }
  | { kind: 'transient'; httpStatus: number };

/**
 * GET /rest/api/3/issue/{issueIdOrKey} (scope read:jira-work), called with api.asUser().
 * Jira enforces Browse projects and issue security, so a 200 is also the issue-view check,
 * and it maps the key the Rovo action receives to the id the store is keyed by.
 */
export interface JiraPort {
  getIssue(issueKeyOrId: string, as: 'user'): Promise<IssueFetch>;
}

/** One issue returned by a JQL search. Everything here was returned by Jira to the invoking user. */
export interface IssueSummary { id: string; key: string; summary: string; project: string; jiraStatus: string }

export type IssueSearch =
  | { kind: 'ok'; issues: IssueSummary[] }
  /** 401 or 403: the user cannot search at all. */
  | { kind: 'unavailable'; httpStatus: number }
  /** 400: Jira rejected the query, for example because one id in `id in (...)` does not exist or is not visible. Callers split the batch. */
  | { kind: 'rejected'; httpStatus: number }
  | { kind: 'transient'; httpStatus: number };

/**
 * POST /rest/api/3/search/jql as the user (scope read:jira-work). Jira applies Browse Projects and issue
 * security, so the result is the authorization gate for every cross-issue read. Kept apart from JiraPort's
 * single-issue lookup so existing fakes of JiraPort stay valid.
 */
export interface JiraSearchPort extends JiraPort {
  searchIssues(jql: string, as: 'user'): Promise<IssueSearch>;
}
