export type Person = {
  id: string
  name: string | null
  hidden: boolean
  coverId: string | null
  photoCount: number
  manualCover: boolean
  provisional: boolean
}

export type MergeQuestion = { first: Person; second: Person }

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

export function validPerson(value: unknown): value is Person {
  return (
    isRecord(value) &&
    isId(value.id) &&
    (value.name === null || typeof value.name === 'string') &&
    typeof value.hidden === 'boolean' &&
    (value.coverId === null || isId(value.coverId)) &&
    isCount(value.photoCount) &&
    typeof value.manualCover === 'boolean' &&
    typeof value.provisional === 'boolean'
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

function validStatusLists({ history, mergeQuestions }: Record<string, unknown>): boolean {
  return Array.isArray(history) && history.every(validHistoryEntry) &&
    Array.isArray(mergeQuestions) && mergeQuestions.every(validMergeQuestion)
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
