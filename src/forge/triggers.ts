// Change detection entry points.
//  - onPageEvent: Confluence page events (fast path). A transient fetch failure returns an
//    InvocationError so the platform retries (at most 4 times); duplicates and out-of-order
//    events are absorbed by the version gate in the lifecycle.
//  - onSchedule: hourly reconcile (guaranteed path). It re-checks every anchored page, so a missed
//    or undeliverable event is caught within the hour. Scheduled runs are not retried.
// Logs carry counts only: never page text, titles or ids of restricted content.
import { InvocationError, InvocationErrorCode } from '@forge/events';
import { handlePageEvent, reconcile, type Deps } from '../contract/service';

export const onPageEvent = (makeDeps: () => Deps) => async (event: unknown): Promise<InvocationError | undefined> => {
  let r;
  try {
    r = await handlePageEvent(makeDeps(), event);
  } catch (err) {
    // e.g. the issue lookup failed: retry the event; the hourly reconcile is the backstop.
    console.error('contextlock page event failed:', err instanceof Error ? err.name : typeof err);
    return new InvocationError({ retryAfter: 60, retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST });
  }
  if (r.failed.length) console.error(`contextlock: ${r.failed.length} contract(s) failed validation`);
  if (r.retry.length) return new InvocationError({ retryAfter: 60, retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST });
  return undefined;
};

export async function onSchedule(makeDeps: () => Deps): Promise<void> {
  const r = await reconcile(makeDeps());
  console.log(`contextlock reconcile: pages=${r.pages} committed=${r.committed.length} unchanged=${r.unchanged.length} retry=${r.retry.length} failed=${r.failed.length}`);
}
