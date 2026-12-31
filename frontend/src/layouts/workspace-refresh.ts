const WORKSPACE_REFRESH_TIMEOUT_MS = 15_000

export function createWorkspaceRefresh(load: (signal: AbortSignal) => Promise<void>) {
  const lifetime = new AbortController()
  let running = false
  let dirty = false

  async function drain() {
    running = true
    try {
      while (dirty && !lifetime.signal.aborted) {
        dirty = false
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(WORKSPACE_REFRESH_TIMEOUT_MS)])
        try { await load(signal) } catch { /* WHY: Retain the last successful result on a transient failure. */ }
      }
    } finally { running = false }
  }

  return {
    request: () => {
      if (lifetime.signal.aborted) return
      dirty = true
      if (!running) void drain()
    },
    dispose() { lifetime.abort() },
  }
}
