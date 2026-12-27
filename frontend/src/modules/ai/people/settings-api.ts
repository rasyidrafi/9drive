import { isCount, validStatus } from './people-status-contract.ts'
import { root, type GroupingScope } from './people-paths.ts'

export type PeopleSettingsAction = 'enable' | 'disable' | 'reset' | 'retry'

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>
type SettingsRead = { signal: AbortSignal }
type SettingsChange = SettingsRead & { action: PeopleSettingsAction; revision: number; groupingScope?: GroupingScope }

export function isGroupingScopeAction(action: PeopleSettingsAction): action is 'reset' | 'retry' {
  return action === 'reset' || action === 'retry'
}

function settingsChangeRequest({ action, revision, signal, groupingScope }: SettingsChange) {
  if (!isGroupingScopeAction(action)) {
    return { endpoint: 'policy', options: { method: 'PUT', signal, body: JSON.stringify({ enabled: action === 'enable', revision }) } }
  }
  if (groupingScope === undefined) throw new Error('Choose a grouping scope')
  return { endpoint: action, options: { method: 'POST', signal, body: JSON.stringify({ revision, ...groupingScope }) } }
}

export function createPeopleSettingsApi({ fetchJson, onWithdrawal }: { fetchJson: FetchJson; onWithdrawal?: () => void }) {
  return {
    async status({ signal }: SettingsRead) {
      const data = await fetchJson<unknown>(`${root}/status`, {
        signal,
        cache: 'no-store',
      })
      if (!validStatus(data)) throw new Error('Invalid People status')
      return data
    },
    async mutate(change: SettingsChange) {
      const { action, revision } = change
      const { endpoint, options } = settingsChangeRequest(change)
      const invalidates = action === 'disable' || action === 'reset'
      if (invalidates) onWithdrawal?.()
      const result = await fetchJson<{ revision?: number } | null | undefined>(`${root}/${endpoint}`, options)
      const confirmedRevision = result?.revision
      if (!isCount(confirmedRevision) || confirmedRevision < revision)
        throw new Error('Unconfirmed People change')
      if (invalidates) onWithdrawal?.()
    },
  }
}
