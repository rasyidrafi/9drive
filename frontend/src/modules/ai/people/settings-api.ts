import { isCount, validStatus } from './people-status-contract.ts'
import { root } from './people-paths.ts'

export type PeopleSettingsAction = 'enable' | 'disable' | 'reset' | 'retry'

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>
type SettingsRead = { signal: AbortSignal }
type SettingsChange = SettingsRead & { action: PeopleSettingsAction; revision: number }

export function createPeopleSettingsApi({ fetchJson }: { fetchJson: FetchJson }) {
  return {
    async status({ signal }: SettingsRead) {
      const data = await fetchJson<unknown>(`${root}/status`, {
        signal,
        cache: 'no-store',
      })
      if (!validStatus(data)) throw new Error('Invalid People status')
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
