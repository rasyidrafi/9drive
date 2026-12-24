export type VectorPolicy = { image: boolean; face: boolean }
type VectorStatus = {
  healthy: boolean
  indexed: number
  pending: number
  failed: number
  points: number
  policy: VectorPolicy
  lastSyncAt: string | null
}

function isAbsent(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404
}

function validPolicy(value: VectorPolicy | null | undefined): value is VectorPolicy {
  return typeof value?.image === 'boolean' && typeof value?.face === 'boolean'
}

function samePolicy(a: VectorPolicy, b: VectorPolicy) {
  return a.image === b.image && a.face === b.face
}

export function createVectorIndexApi(fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>) {
  return {
    async status(signal: AbortSignal) {
      const data = await fetchJson<VectorStatus>('/system/ai/vector/status', { signal, cache: 'no-store' })
      if (!data || typeof data.healthy !== 'boolean' || !validPolicy(data.policy) ||
        ![data.indexed, data.pending, data.failed, data.points].every((count) => Number.isSafeInteger(count) && count >= 0) ||
        (data.lastSyncAt !== null && (typeof data.lastSyncAt !== 'string' || !Number.isFinite(Date.parse(data.lastSyncAt))))) {
        throw new Error('Invalid vector index status')
      }
      return data
    },
    async save({ image, face }: VectorPolicy, signal: AbortSignal) {
      const policy = await fetchJson<VectorPolicy>('/system/ai/vector/policy', { method: 'PUT', signal, body: JSON.stringify({ image, face }) })
      if (!validPolicy(policy) || !samePolicy(policy, { image, face })) throw new Error('Unconfirmed vector index policy')
      return policy
    },
  }
}

type Snapshot = {
  phase: 'loading' | 'ready' | 'failed' | 'saving' | 'disabled'
  status: VectorStatus | null
  draft: VectorPolicy | null
  notice: 'saved' | 'withdrawn' | 'unconfirmed' | null
}

const initial: Snapshot = { phase: 'loading', status: null, draft: null, notice: null }

export function vectorPolicyChanged({ status, draft }: Snapshot) {
  return Boolean(status && draft && !samePolicy(status.policy, draft))
}

export function createVectorIndexSettings(api: ReturnType<typeof createVectorIndexApi>) {
  let snapshot = initial
  let request: AbortController | null = null
  const listeners = new Set<() => void>()

  function update(change: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...change }
    listeners.forEach((listener) => listener())
  }

  function disable() { update({ ...initial, phase: 'disabled' }) }

  async function read(signal: AbortSignal) {
    update({ phase: 'loading', draft: null })
    try {
      const status = await api.status(signal)
      if (!signal.aborted) update({ phase: 'ready', status, draft: status.policy })
    } catch (error) {
      if (signal.aborted) return
      if (isAbsent(error)) disable()
      else update({ phase: 'failed' })
    }
  }

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (request || snapshot.phase === 'disabled') return
    const controller = new AbortController()
    request = controller
    try { await action(controller.signal) }
    finally { if (request === controller) request = null }
  }

  function savePolicy(policy: VectorPolicy) {
    const was = snapshot.status?.policy
    const withdrew = Boolean((was?.image && !policy.image) || (was?.face && !policy.face)) || snapshot.phase === 'failed'
    return run(async (signal) => {
      update({ phase: 'saving', draft: null, notice: null })
      try {
        const saved = await api.save(policy, signal)
        if (signal.aborted) return
        update({ status: snapshot.status && { ...snapshot.status, policy: saved }, notice: withdrew ? 'withdrawn' : 'saved' })
      } catch (error) {
        if (signal.aborted) return
        if (isAbsent(error)) disable()
        else update({ phase: 'failed', notice: 'unconfirmed' })
        return
      }
      await read(signal)
    })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: () => run((signal) => { update({ notice: null }); return read(signal) }),
    setConsent(kind: keyof VectorPolicy, allowed: boolean) {
      if (snapshot.phase === 'ready' && snapshot.draft) update({ draft: { ...snapshot.draft, [kind]: allowed }, notice: null })
    },
    save() {
      if (snapshot.phase === 'ready' && snapshot.draft && vectorPolicyChanged(snapshot)) return savePolicy(snapshot.draft)
    },
    // PUT replaces the whole policy. With stale or unknown settings, only an explicit all-off write cannot restore consent.
    withdrawBoth() {
      if (snapshot.phase === 'failed') return savePolicy({ image: false, face: false })
    },
    cancel() { request?.abort(); request = null },
  }
}
