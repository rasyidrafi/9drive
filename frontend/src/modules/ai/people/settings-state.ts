import type { createVectorIndexSettings } from '../vector-index-settings'
import type { Status as PeopleSettingsStatus } from './api'
import type { GroupingScope } from './people-paths.ts'
import { isGroupingScopeAction, type createPeopleSettingsApi, type PeopleSettingsAction } from './settings-api.ts'

const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409

type Phase = 'loading' | 'ready' | 'saving' | 'failed' | 'disabled'
type Snapshot = {
  phase: Phase
  status: PeopleSettingsStatus | null
  confirmation: PeopleSettingsAction | null
  indexUpdating: boolean
  notice: PeopleSettingsAction | 'conflict' | 'unconfirmed' | null
}

const initial: Snapshot = {
  phase: 'loading',
  status: null,
  confirmation: null,
  indexUpdating: false,
  notice: null,
}

function httpStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
}

export function canChangePeopleSettings(
  { phase, status, indexUpdating }: Snapshot,
  action: PeopleSettingsAction,
) {
  if (phase !== 'ready' || !status || indexUpdating) return false
  return allowsAction(status, action)
}

function allowsAction(status: PeopleSettingsStatus, action: PeopleSettingsAction) {
  switch (action) {
    case 'enable':
      return !status.enabled && status.indexing
    case 'disable':
      return status.enabled
    case 'reset':
      return true
    case 'retry':
      return status.enabled && status.indexing && hasGroupingWorkToRetry(status)
  }
}

export function hasGroupingWorkToRetry(status: PeopleSettingsStatus): boolean {
  return status.failed > 0 || status.scopes?.some(scope => scope.disposition === 'available' && !scope.enabled) === true
}

function createSettingsStore() {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(this: void, change: Partial<Snapshot>) {
      snapshot = { ...snapshot, ...change }
      listeners.forEach((listener) => listener())
    },
  }
}

type SettingsApi = ReturnType<typeof createPeopleSettingsApi>
type Requests = { read: AbortController | null; write: AbortController | null }
type SettingsRuntime = ReturnType<typeof createSettingsStore> & {
  api: SettingsApi
  requests: Requests
}

async function readStatus({ api, requests, update }: SettingsRuntime, controller: AbortController) {
  try {
    const status = await api.status({ signal: controller.signal })
    if (!controller.signal.aborted) update({ phase: 'ready', status })
  } catch (error) {
    if (controller.signal.aborted) return
    if (httpStatus(error) === HTTP_NOT_FOUND) update({ ...initial, phase: 'disabled' })
    else update({ phase: 'failed' })
  } finally {
    if (requests.read === controller) requests.read = null
  }
}

async function refreshStatus(runtime: SettingsRuntime, clearNotice = false) {
  const { getSnapshot, requests, update } = runtime
  const { phase, indexUpdating } = getSnapshot()
  if (requests.write || phase === 'disabled' || indexUpdating) return
  requests.read?.abort()
  const controller = new AbortController()
  requests.read = controller
  update({ phase: 'loading', confirmation: null, ...(clearNotice ? { notice: null } : {}) })
  await readStatus(runtime, controller)
}

function writeFailure(error: unknown): Partial<Snapshot> {
  const status = httpStatus(error)
  if (status === HTTP_NOT_FOUND) return { ...initial, phase: 'disabled' }
  return { notice: status === HTTP_CONFLICT ? 'conflict' : 'unconfirmed' }
}

function pendingChange({ getSnapshot, requests }: SettingsRuntime) {
  const snapshot = getSnapshot()
  const { confirmation, status } = snapshot
  if (
    requests.write ||
    !status ||
    !confirmation ||
    !canChangePeopleSettings(snapshot, confirmation)
  )
    return null
  return { confirmation, revision: status.revision }
}

async function confirmChange(runtime: SettingsRuntime, groupingScope?: GroupingScope) {
  const { api, requests, update } = runtime
  const change = pendingChange(runtime)
  if (!change) return
  const { confirmation, revision } = change
  if (isGroupingScopeAction(confirmation) && groupingScope === undefined) return
  const controller = new AbortController()
  requests.write = controller
  update({ phase: 'saving', notice: null })
  try {
    await api.mutate({ action: confirmation, revision, signal: controller.signal, groupingScope })
    if (!controller.signal.aborted) update({ notice: confirmation })
  } catch (error) {
    if (controller.signal.aborted) return
    const failure = writeFailure(error)
    update(failure)
    if (failure.phase === 'disabled') return
  } finally {
    if (requests.write === controller) requests.write = null
  }
  if (controller.signal.aborted) return
  update({ phase: 'loading' })
  await refreshStatus(runtime)
}

type VectorSettings = ReturnType<typeof createVectorIndexSettings>

function watchIndexConsent(runtime: SettingsRuntime, vectorSettings: VectorSettings) {
  const { getSnapshot, requests, update } = runtime
  function setIndexUpdating(indexUpdating: boolean) {
    const snapshot = getSnapshot()
    if (snapshot.phase === 'disabled' || snapshot.indexUpdating === indexUpdating) return
    update({
      indexUpdating,
      confirmation: null,
      ...(!indexUpdating && !requests.write ? { phase: 'loading' } : {}),
    })
    if (!indexUpdating) void refreshStatus(runtime)
  }

  let previous = vectorSettings.getSnapshot()
  const unsubscribe = vectorSettings.subscribe(() => {
    const next = vectorSettings.getSnapshot()
    const wasSaving = previous.phase === 'saving'
    const wasFaceIndexing = previous.status?.policy.face
    previous = next
    if (wasSaving !== (next.phase === 'saving')) setIndexUpdating(next.phase === 'saving')
    else if (wasFaceIndexing !== next.status?.policy.face) void refreshStatus(runtime)
  })
  const isSaving = previous.phase === 'saving'
  if (getSnapshot().indexUpdating !== isSaving) setIndexUpdating(isSaving)
  else if (!isSaving) void refreshStatus(runtime)
  return unsubscribe
}

export function createPeopleSettings(api: SettingsApi) {
  const { getSnapshot, subscribe, update } = createSettingsStore()
  const requests: Requests = { read: null, write: null }
  const runtime = { api, getSnapshot, subscribe, update, requests }
  return {
    getSnapshot,
    subscribe,
    refresh: () => refreshStatus(runtime, true),
    watchIndexConsent: (vectorSettings: VectorSettings) =>
      watchIndexConsent(runtime, vectorSettings),
    open(action: PeopleSettingsAction) {
      if (canChangePeopleSettings(getSnapshot(), action)) update({ confirmation: action })
    },
    close(this: void) {
      if (!requests.write && getSnapshot().confirmation) update({ confirmation: null })
    },
    confirm: (scope?: GroupingScope) => confirmChange(runtime, scope),
    cancel() {
      requests.read?.abort()
      requests.write?.abort()
      requests.read = requests.write = null
    },
  }
}
