// Backend calls shared by the issue panel and the Home page. Every call goes through here, so a thrown
// bridge error or an unexpected reply shape becomes a fixed error code instead of breaking the render.
import { invoke } from '@forge/bridge';

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string };

export async function call<T>(name: string, payload: Record<string, unknown> = {}): Promise<Reply<T>> {
  try {
    const r: unknown = await invoke(name, payload);
    return typeof r === 'object' && r !== null && typeof (r as { ok?: unknown }).ok === 'boolean' ? r as Reply<T> : { ok: false, error: 'internal-error' };
  } catch {
    return { ok: false, error: 'internal-error' };
  }
}
