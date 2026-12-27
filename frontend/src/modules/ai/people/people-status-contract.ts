export type Person = {
  id: string
  kind: 'identity' | 'cluster'
  identityId: string | null
  profileIds: string[]
  clusterIds: string[]
  name: string | null
  hidden: boolean
  coverId: string | null
  photoCount: number
  manualCover: boolean
  provisional: boolean
}

export type MergeQuestion = { first: Person; second: Person }

export type PeopleScopeStatus = {
  profileId: string; disposition: string; enabled: boolean; workerAvailable: boolean
  pending: number; pendingIndex: number; failed: number; processed: number; review: number; lastSyncAt: string | null
}

export type Status = {
  enabled: boolean
  indexing: boolean
  revision: number
  pending: number
  pendingIndex: number
  failed: number
  processed: number
  review: number
  mergeQuestions: MergeQuestion[]
  lastSyncAt: string | null
  workerAvailable: boolean
  healthy: boolean
  canUndo: boolean
  undoConflict: string | null
  history: { kind: string; createdAt: string }[]
  scopes?: PeopleScopeStatus[]
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isId) && new Set(value).size === value.length
}

function validMembership(value: Record<string, unknown>): boolean {
  if (!isIdList(value.profileIds) || !isIdList(value.clusterIds)) return false
  if (value.kind === 'identity') return value.identityId === value.id
  return value.kind === 'cluster' && value.clusterIds.length === 1 && value.clusterIds[0] === value.id &&
    value.profileIds.length === 1 && (value.identityId === null || isId(value.identityId))
}

export function validPerson(value: unknown): value is Person {
  return (
    isRecord(value) &&
    isId(value.id) &&
    validMembership(value) &&
    (value.name === null || typeof value.name === 'string') &&
    [value.hidden, value.manualCover, value.provisional].every(flag => typeof flag === 'boolean') &&
    (value.coverId === null || isId(value.coverId)) &&
    isCount(value.photoCount)
  )
}

function validMergeQuestion(value: unknown): value is MergeQuestion {
  return isRecord(value) && validPerson(value.first) && validPerson(value.second) && value.first.id !== value.second.id
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function validHistoryEntry(value: unknown) {
  return isRecord(value) && typeof value.kind === 'string' && value.kind !== '' && isDate(value.createdAt)
}

function validStatusLists({ history, mergeQuestions, scopes }: Record<string, unknown>): boolean {
  return Array.isArray(history) && history.every(validHistoryEntry) &&
    Array.isArray(mergeQuestions) && mergeQuestions.every(validMergeQuestion) &&
    (scopes === undefined || (Array.isArray(scopes) && scopes.every(validScope)))
}

function validScope(value: unknown): value is PeopleScopeStatus {
  return isRecord(value) && isId(value.profileId) && isId(value.disposition) &&
    typeof value.enabled === 'boolean' && typeof value.workerAvailable === 'boolean' &&
    [value.pending, value.pendingIndex, value.failed, value.processed, value.review].every(isCount) &&
    (value.lastSyncAt === null || isDate(value.lastSyncAt))
}

export function validStatus(value: unknown): value is Status {
  return (
    isRecord(value) &&
    [value.enabled, value.indexing, value.workerAvailable, value.healthy, value.canUndo].every(
      (flag) => typeof flag === 'boolean',
    ) &&
    [value.revision, value.pending, value.pendingIndex, value.failed, value.processed, value.review].every(isCount) &&
    (value.lastSyncAt === null || isDate(value.lastSyncAt)) &&
    (value.undoConflict === null || typeof value.undoConflict === 'string') &&
    validStatusLists(value)
  )
}
