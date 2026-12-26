import type { Status } from './api'
import { root } from './people-paths.ts'

export type PeopleSettingsAction = 'enable' | 'disable' | 'reset' | 'retry'

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>
type SettingsRead = { signal: AbortSignal }
type SettingsChange = SettingsRead & { action: PeopleSettingsAction; revision: number }

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function isValidStatus(data: Status | null | undefined): data is Status {
  return (
    data != null &&
    [data.enabled, data.indexing, data.calibrated, data.healthy, data.canUndo].every(
      (value) => typeof value === 'boolean',
    ) &&
    [data.revision, data.pending, data.failed, data.processed, data.review].every(isCount) &&
    (data.lastSyncAt === null ||
      (typeof data.lastSyncAt === 'string' && Number.isFinite(Date.parse(data.lastSyncAt))))
  )
}

export function createPeopleSettingsApi({ fetchJson }: { fetchJson: FetchJson }) {
  return {
    async status({ signal }: SettingsRead) {
      const data = await fetchJson<Status | null | undefined>(`${root}/status`, {
        signal,
        cache: 'no-store',
      })
      if (!isValidStatus(data)) throw new Error('Invalid People status')
      return data
    },
    async mutate({ action, revision, signal }: SettingsChange) {
      const policy = action === 'enable' || action === 'disable'
      const result = await fetchJson<{ revision?: number } | null | undefined>(
        `${root}/${policy ? 'policy' : action}`,
        {
          method: policy ? 'PUT' : 'POST',
          signal,
          body: JSON.stringify(policy ? { enabled: action === 'enable', revision } : { revision }),
        },
      )
      const confirmedRevision = result?.revision
      if (!isCount(confirmedRevision) || confirmedRevision < revision)
        throw new Error('Unconfirmed People change')
    },
  }
}
