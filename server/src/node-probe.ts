/**
 * Whether a node's agent answers `/healthz`. One slow or lost answer never marks a busy node offline: the probe waits up to
 * `timeoutMs`, tries once more, and keeps the node online for `graceMs` after its last good answer.
 */
export function nodeProbe(opts?: { timeoutMs?: number; graceMs?: number; now?: () => number; fetchFn?: typeof fetch }) {
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const graceMs = opts?.graceMs ?? 30000;
  const now = opts?.now ?? Date.now;
  const doFetch = opts?.fetchFn ?? fetch;
  const lastOk = new Map<string, number>();
  const once = async (url: string): Promise<boolean> => {
    try {
      const r = await doFetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
      void r.body?.cancel().catch(() => {});
      return r.ok;
    } catch {
      return false;
    }
  };
  return async (name: string, url: string): Promise<boolean> => {
    if ((await once(url)) || (await once(url))) {
      lastOk.set(name, now());
      return true;
    }
    const t = lastOk.get(name);
    return t !== undefined && now() - t < graceMs;
  };
}
