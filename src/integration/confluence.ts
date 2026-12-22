// Pure mappers at the Confluence boundary: event payload -> page id, REST response -> PageFetch.
// Sources: https://developer.atlassian.com/platform/forge/events-reference/confluence/ and the
// v2 "Get page by id" operation (GET /wiki/api/v2/pages/{id}).
import type { PageFetch, PageStatus } from './ports';

/**
 * Events the trigger module subscribes to (scope read:confluence-content.summary). Trashed and
 * deleted events also need write:confluence-content, so they are left to the daily reconcile,
 * which keeps the app read-only on Confluence. Events may repeat: the platform retries timeouts.
 */
export const SUBSCRIBED_EVENTS = [
  'avi:confluence:updated:page',
  'avi:confluence:permissions_updated:page',
  // Live docs do not emit updated:page; these mark the end of their edit sessions (payload has subType 'live').
  'avi:confluence:started:page',
  'avi:confluence:snapshotted:page',
  'avi:confluence:published:page',
] as const;

const PAGE_ID = /^\d{1,20}$/;
const PAGE_STATUSES: readonly PageStatus[] = ['current', 'archived', 'trashed', 'deleted', 'historical', 'draft'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns the page to re-check, or null for anything ContextLock ignores or cannot trust. */
export function parsePageEvent(payload: unknown): { eventType: string; pageId: string } | null {
  if (!isObj(payload) || !isObj(payload['content'])) return null;
  const { eventType, selfGenerated, content } = payload as { eventType: unknown; selfGenerated: unknown; content: Obj };
  if (typeof eventType !== 'string' || !(SUBSCRIBED_EVENTS as readonly string[]).includes(eventType)) return null;
  if (selfGenerated === true) return null;
  if (content['type'] !== 'page' || typeof content['id'] !== 'string' || !PAGE_ID.test(content['id'])) return null;
  // The event's own version is ignored on purpose: events arrive out of order, so the handler
  // fetches the page and gates on the version it actually read.
  return { eventType, pageId: content['id'] };
}

/** Path for the v2 page GET. The Forge adapter passes it through route`` as well. */
export function pagePath(pageId: string): string {
  if (!PAGE_ID.test(pageId)) throw new Error(`invalid page id: ${pageId}`);
  return `/wiki/api/v2/pages/${pageId}?body-format=storage`;
}

/** Path for the v2 bulk page GET (titles only, no body). At most 250 ids per call. */
export function pageTitlesPath(pageIds: string[]): string {
  if (pageIds.length < 1 || pageIds.length > 250) throw new Error(`invalid page id count: ${pageIds.length}`);
  for (const id of pageIds) if (!PAGE_ID.test(id)) throw new Error(`invalid page id: ${id}`);
  return `/wiki/api/v2/pages?id=${pageIds.join(',')}&limit=250`;
}

/** Titles from a bulk page GET. Anything unexpected is dropped: only requested ids with a non-empty title survive. */
export function mapPageTitles(httpStatus: number, json: unknown, requested: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (httpStatus !== 200 || !isObj(json) || !Array.isArray(json['results'])) return out;
  const wanted = new Set(requested);
  for (const r of json['results']) {
    if (isObj(r) && typeof r['id'] === 'string' && wanted.has(r['id']) && typeof r['title'] === 'string' && r['title'].trim()) {
      out.set(r['id'], r['title']);
    }
  }
  return out;
}

export function mapPageResponse(pageId: string, httpStatus: number, json: unknown): PageFetch {
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) return { kind: 'unavailable', pageId, httpStatus };
  const transient: PageFetch = { kind: 'transient', pageId, httpStatus };
  if (httpStatus !== 200 || !isObj(json)) return transient;
  const version = isObj(json['version']) ? json['version']['number'] : undefined;
  const storage = isObj(json['body']) && isObj(json['body']['storage']) ? json['body']['storage']['value'] : undefined;
  const status = json['status'];
  if (json['id'] !== pageId || !Number.isSafeInteger(version) || (version as number) < 1 || typeof storage !== 'string'
    || !PAGE_STATUSES.includes(status as PageStatus)) return transient;
  return { kind: 'page', pageId, version: version as number, status: status as PageStatus, title: typeof json['title'] === 'string' ? json['title'] : '', body: storage };
}
