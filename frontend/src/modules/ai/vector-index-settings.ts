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

const HTTP_NOT_FOUND = 404

function isAbsent(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === HTTP_NOT_FOUND
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function validPolicy(value: unknown): value is VectorPolicy {
  return isRecord(value) && typeof value.image === 'boolean' && typeof value.face === 'boolean'
}

function validStatus(value: unknown): value is VectorStatus {
  if (!isRecord(value) || typeof value.healthy !== 'boolean' || !validPolicy(value.policy)) return false
  const { indexed, pending, failed, points, lastSyncAt } = value
  return [indexed, pending, failed, points].every((count) => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) &&
    (lastSyncAt === null || (typeof lastSyncAt === 'string' && Number.isFinite(Date.parse(lastSyncAt))))
}

function samePolicy(left: VectorPolicy, right: VectorPolicy) {
  return left.image === right.image && left.face === right.face
}

export function createVectorIndexApi(fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>, onFaceWithdrawal?: () => void) {
  return {
    async status(signal: AbortSignal) {
      const data = await fetchJson<unknown>('/system/ai/vector/status', { signal, cache: 'no-store' })
      if (!validStatus(data)) throw new Error('Invalid vector index status')
      return data
    },
    async save({ image, face }: VectorPolicy, signal: AbortSignal) {
      if (!face) onFaceWithdrawal?.()
      const policy = await fetchJson<unknown>('/system/ai/vector/policy', { method: 'PUT', signal, body: JSON.stringify({ image, face }) })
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

type VectorApi = ReturnType<typeof createVectorIndexApi>
type UpdateSnapshot = (change: Partial<Snapshot>) => void

function vectorStatusReader(api: VectorApi, update: UpdateSnapshot) {
  return async (signal: AbortSignal) => {
    update({ phase: 'loading', draft: null })
    try {
      const status = await api.status(signal)
      if (!signal.aborted) update({ phase: 'ready', status, draft: status.policy })
    } catch (error) {
      if (signal.aborted) return
      update(isAbsent(error) ? { ...initial, phase: 'disabled' } : { phase: 'failed' })
    }
  }
}

function isWithdrawal(snapshot: Snapshot, policy: VectorPolicy) {
  const was = snapshot.status?.policy
  return snapshot.phase === 'failed' || (was?.image === true && !policy.image) || (was?.face === true && !policy.face)
}

function vectorPolicyWriter(api: VectorApi, update: UpdateSnapshot) {
  return async ({ policy, snapshot, signal }: { policy: VectorPolicy; snapshot: Snapshot; signal: AbortSignal }) => {
    const withdrew = isWithdrawal(snapshot, policy)
    update({ phase: 'saving', draft: null, notice: null })
    try {
      const saved = await api.save(policy, signal)
      if (signal.aborted) return false
      update({ status: snapshot.status && { ...snapshot.status, policy: saved }, notice: withdrew ? 'withdrawn' : 'saved' })
      return true
    } catch (error) {
      if (!signal.aborted) update(isAbsent(error) ? { ...initial, phase: 'disabled' } : { phase: 'failed', notice: 'unconfirmed' })
      return false
    }
  }
}

export function createVectorIndexSettings(api: VectorApi) {
  let snapshot = initial
  let request: AbortController | null = null
  const listeners = new Set<() => void>()

  function update(change: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...change }
    listeners.forEach((listener) => listener())
  }

  const read = vectorStatusReader(api, update)
  const write = vectorPolicyWriter(api, update)

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (request || snapshot.phase === 'disabled') return
    const controller = new AbortController()
    request = controller
    try { await action(controller.signal) }
    finally { if (request === controller) request = null }
  }

  function savePolicy(policy: VectorPolicy) {
    return run(async (signal) => {
      if (await write({ policy, snapshot, signal }) && !signal.aborted) await read(signal)
    })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(this: void, listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: () => run((signal) => { update({ notice: null }); return read(signal) }),
    setConsent(kind: keyof VectorPolicy, allowed: boolean) {
      if (snapshot.phase === 'ready' && snapshot.draft) update({ draft: { ...snapshot.draft, [kind]: allowed }, notice: null })
    },
    save() {
      if (snapshot.phase === 'ready' && snapshot.draft && vectorPolicyChanged(snapshot)) return savePolicy(snapshot.draft)
    },
    withdrawBoth() {
      if (snapshot.phase === 'failed') return savePolicy({ image: false, face: false })
    },
    cancel() { request?.abort(); request = null },
  }
}
