export type VectorPolicy = { image: boolean; face: boolean }
export type VectorProfileStatus = {
  profileId: string; state: string; retainIndex: boolean; pending: number; indexed: number; failed: number; cleanupPending: number
}
type VectorStatus = {
  healthy: boolean
  indexed: number
  pending: number
  failed: number
  points: number
  policy: VectorPolicy
  lastSyncAt: string | null
  profiles?: VectorProfileStatus[]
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

function validCount(count: unknown): boolean {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
}

function validProfile(value: unknown): value is VectorProfileStatus {
  return isRecord(value) && typeof value.profileId === 'string' && typeof value.state === 'string' && typeof value.retainIndex === 'boolean' &&
    [value.pending, value.indexed, value.failed, value.cleanupPending].every(validCount)
}

function validStatus(value: unknown): value is VectorStatus {
  if (!isRecord(value) || typeof value.healthy !== 'boolean' || !validPolicy(value.policy)) return false
  const { indexed, pending, failed, points, lastSyncAt } = value
  return [indexed, pending, failed, points].every(validCount) &&
    (value.profiles === undefined || (Array.isArray(value.profiles) && value.profiles.every(validProfile))) &&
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
    async retry(profileId: string, signal: AbortSignal) {
      const result = await fetchJson<unknown>(`/system/ai/vector/profiles/${encodeURIComponent(profileId)}/retry`, { method: 'POST', body: '{}', signal, cache: 'no-store' })
      if (!isRecord(result) || result.profileId !== profileId || result.queued !== true) throw new Error('Unconfirmed index retry')
    },
  }
}

type Snapshot = {
  phase: 'loading' | 'ready' | 'failed' | 'saving' | 'disabled'
  status: VectorStatus | null
  draft: VectorPolicy | null
  notice: 'saved' | 'withdrawn' | 'unconfirmed' | 'retry-queued' | 'retry-unconfirmed' | null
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

  function retryProfile(profileId: string) {
    if (snapshot.phase !== 'ready' || vectorPolicyChanged(snapshot)) return
    return run(async signal => {
      update({ phase: 'saving', notice: null })
      try {
        await api.retry(profileId, signal)
        if (signal.aborted) return
        update({ notice: 'retry-queued' })
        await read(signal)
      } catch {
        if (!signal.aborted) update({ phase: 'ready', notice: 'retry-unconfirmed' })
      }
    })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(this: void, listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: () => run((signal) => { update({ notice: null }); return read(signal) }),
    retryProfile,
    setConsent(kind: keyof VectorPolicy, allowed: boolean) {
      if (snapshot.phase === 'ready' && snapshot.draft) update({ draft: { ...snapshot.draft, [kind]: allowed }, notice: null })
    },
    reset() {
      if (snapshot.phase === 'ready' && snapshot.status && vectorPolicyChanged(snapshot)) update({ draft: snapshot.status.policy, notice: null })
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
