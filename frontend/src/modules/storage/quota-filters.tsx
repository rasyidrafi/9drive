import { Select } from '@/components/ui/select'
import { useState } from 'react'
import { accountName, providerLabel, type ConnectedAccount } from './metrics'

export function useQuotaFilters(accounts: ConnectedAccount[]) {
  const [provider, setProvider] = useState('')
  const [accountId, setAccountId] = useState('')
  const providers = [...new Set(accounts.map(account => account.provider))]
  const chosenProvider = providers.includes(provider) ? provider : ''
  const providerAccounts = accounts.filter(account => chosenProvider === '' || account.provider === chosenProvider)
  const chosenAccount = providerAccounts.some(account => account.id === accountId) ? accountId : ''
  const visibleAccounts = providerAccounts.filter(account => chosenAccount === '' || account.id === chosenAccount)
  return { providers, providerAccounts, chosenProvider, chosenAccount, visibleAccounts, setAccountId,
    chooseProvider: (value: string) => { setProvider(value); setAccountId('') } }
}

export function QuotaFilters({ count, filters }: { count: number; filters: ReturnType<typeof useQuotaFilters> }) {
  const { chosenProvider, chosenAccount, visibleAccounts, providers, providerAccounts, chooseProvider, setAccountId } = filters
  return <details className="quota-filters">
    <summary>{chosenProvider !== '' || chosenAccount !== '' ? `Filtered · ${visibleAccounts.length} of ${count} accounts` : 'Filter accounts'}</summary>
    <div className="storage-controls">
      <div className="storage-field"><label htmlFor="quota-provider">Provider</label><Select variant="sm" width="full" id="quota-provider" value={chosenProvider} onChange={event => chooseProvider(event.target.value)}>
        <option value="">All providers</option>{providers.map(item => <option key={item} value={item}>{providerLabel(item)}</option>)}
      </Select></div>
      <div className="storage-field"><label htmlFor="quota-account">Account</label><Select variant="sm" width="full" id="quota-account" value={chosenAccount} onChange={event => setAccountId(event.target.value)}>
        <option value="">All accounts</option>{providerAccounts.map(account => <option key={account.id} value={account.id}>{accountName(account)}{account.email !== accountName(account) ? ` · ${account.email}` : ''}</option>)}
      </Select></div>
    </div>
  </details>
}
