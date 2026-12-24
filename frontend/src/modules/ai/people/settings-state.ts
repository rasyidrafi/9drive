import type { createVectorIndexSettings } from '../vector-index-settings'

const base = '/system/ai/people'

type PeopleSettingsStatus = {
  enabled: boolean
  indexing: boolean
  revision: number
  pending: number
  failed: number
  processed: number
  review: number
  lastSyncAt: string | null
  calibrated: boolean
  healthy: boolean
  canUndo: boolean
}

export type PeopleSettingsAction = 'enable' | 'disable' | 'reset' | 'retry'
type Phase = 'loading' | 'ready' | 'saving' | 'failed' | 'disabled'
type Snapshot = {
  phase: Phase
  status: PeopleSettingsStatus | null
  confirmation: PeopleSettingsAction | null
  indexUpdating: boolean
  notice: PeopleSettingsAction | 'conflict' | 'unconfirmed' | null
}

const initial: Snapshot = { phase: 'loading', status: null, confirmation: null, indexUpdating: false, notice: null }
const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function httpStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
}

export function createPeopleSettingsApi(fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>) {
  return {
    async status(signal: AbortSignal) {
      const data = await fetchJson<PeopleSettingsStatus>(`${base}/status`, { signal, cache: 'no-store' })
      if (!data || ![data.enabled, data.indexing, data.calibrated, data.healthy, data.canUndo].every((value) => typeof value === 'boolean') ||
          ![data.revision, data.pending, data.failed, data.processed, data.review].every(isCount) ||
          (data.lastSyncAt !== null && (typeof data.lastSyncAt !== 'string' || !Number.isFinite(Date.parse(data.lastSyncAt))))) {
        throw new Error('Invalid People status')
      }
      return data
    },
    async mutate(action: PeopleSettingsAction, revision: number, signal: AbortSignal) {
      const policy = action === 'enable' || action === 'disable'
      const result = await fetchJson<{ revision: number }>(`${base}/${policy ? 'policy' : action}`, {
        method: policy ? 'PUT' : 'POST', signal,
        body: JSON.stringify(policy ? { enabled: action === 'enable', revision } : { revision }),
      })
      if (!result || !isCount(result.revision) || result.revision < revision) throw new Error('Unconfirmed People change')
    },
  }
}

export function canChangePeopleSettings({ phase, status, indexUpdating }: Snapshot, action: PeopleSettingsAction) {
  if (phase !== 'ready' || !status || indexUpdating) return false
  switch (action) {
    case 'enable': return !status.enabled && status.indexing
    case 'disable': return status.enabled
    case 'reset': return true
    case 'retry': return status.enabled && status.indexing && status.failed > 0
  }
}

export function createPeopleSettings(api: ReturnType<typeof createPeopleSettingsApi>) {
  let snapshot = initial
  let readRequest: AbortController | null = null
  let writeRequest: AbortController | null = null
  const listeners = new Set<() => void>()

  function update(change: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...change }
    listeners.forEach((listener) => listener())
  }

  function disable() { update({ ...initial, phase: 'disabled' }) }

  async function refresh(clearNotice = false) {
    if (writeRequest || snapshot.phase === 'disabled' || snapshot.indexUpdating) return
    readRequest?.abort()
    const controller = new AbortController()
    readRequest = controller
    update({ phase: 'loading', confirmation: null, ...(clearNotice ? { notice: null } : {}) })
    try {
      const status = await api.status(controller.signal)
      if (!controller.signal.aborted) update({ phase: 'ready', status })
    } catch (error) {
      if (controller.signal.aborted) return
      if (httpStatus(error) === 404) disable()
      else update({ phase: 'failed' })
    } finally {
      if (readRequest === controller) readRequest = null
    }
  }

  function setIndexUpdating(indexUpdating: boolean) {
    if (snapshot.phase === 'disabled' || snapshot.indexUpdating === indexUpdating) return
    update({ indexUpdating, confirmation: null, ...(!indexUpdating && !writeRequest ? { phase: 'loading' } : {}) })
    if (!indexUpdating) void refresh()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh: () => refresh(true),
    watchIndexConsent(vectorSettings: ReturnType<typeof createVectorIndexSettings>) {
      let previous = vectorSettings.getSnapshot()
      const unsubscribe = vectorSettings.subscribe(() => {
        const next = vectorSettings.getSnapshot()
        const wasSaving = previous.phase === 'saving'
        const wasFaceIndexing = previous.status?.policy.face
        previous = next
        // A submitted policy (including an uncertain withdrawal) invalidates any open confirmation.
        if (wasSaving !== (next.phase === 'saving')) setIndexUpdating(next.phase === 'saving')
        else if (wasFaceIndexing !== next.status?.policy.face) void refresh()
      })
      const isSaving = previous.phase === 'saving'
      if (snapshot.indexUpdating !== isSaving) setIndexUpdating(isSaving)
      else if (!isSaving) void refresh()
      return unsubscribe
    },
    open(action: PeopleSettingsAction) {
      if (canChangePeopleSettings(snapshot, action)) update({ confirmation: action })
    },
    close() { if (snapshot.confirmation) update({ confirmation: null }) },
    async confirm() {
      const { status, confirmation } = snapshot
      if (writeRequest || !status || !confirmation || !canChangePeopleSettings(snapshot, confirmation)) return
      const controller = new AbortController()
      writeRequest = controller
      update({ phase: 'saving', confirmation: null, notice: null })
      try {
        await api.mutate(confirmation, status.revision, controller.signal)
        if (!controller.signal.aborted) update({ notice: confirmation })
      } catch (error) {
        if (controller.signal.aborted) return
        if (httpStatus(error) === 404) { disable(); return }
        update({ notice: httpStatus(error) === 409 ? 'conflict' : 'unconfirmed' })
      } finally {
        if (writeRequest === controller) writeRequest = null
      }
      if (controller.signal.aborted) return
      // A stale or uncertain write is never replayed, even after a successful reload.
      update({ phase: 'loading' })
      await refresh()
    },
    cancel() {
      readRequest?.abort()
      writeRequest?.abort()
      readRequest = writeRequest = null
    },
  }
}
