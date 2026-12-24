import { useCallback, useEffect, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { ArrowDown, ArrowUp, Link2, RefreshCw, Settings2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { cn } from '@/lib/utils'
import { accountName, getAccountMetrics, getWorkspaceMetrics, orderRoutingAccounts, providerLabel, type ConnectedAccount } from '@/pages/storage-metrics'
import { displayBytes, errorMessage, ProviderBadge, storageChanged, StorageNotice, StorageValues, useGoogleStorageConnect, useStorageAccounts, type Feedback } from '@/pages/storage-settings-ui'

type RoutingMode = 'most_available' | 'round_robin' | 'priority'
type RoutingPolicy = { mode: RoutingMode; priorityAccountIds: string[] }

const modeDescription: Record<RoutingMode, string> = {
  most_available: 'Prefer uncapped S3 storage, then accounts with the most available space.',
  round_robin: 'Rotate through eligible accounts in the order shown below.',
  priority: 'Try accounts from top to bottom, skipping ones without enough space.',
}

function AccountQuota({ account, busy, canSync, sync }: { account: ConnectedAccount; busy: boolean; canSync: boolean; sync: () => void }) {
  const { uncapped, percent, overLimit } = getAccountMetrics(account)
  const value = percent == null ? null : Math.min(100, Math.max(0, percent))
  const usage = percent == null ? null : `${percent > 0 && percent < 1 ? '<1' : percent.toLocaleString(undefined, { maximumFractionDigits: 1 })}% used`
  const lastSyncedAt = account.storageAccount?.lastSyncedAt
  return (
    <article className="storage-panel storage-stack">
      <div className="storage-row">
        <div className="storage-identity">
          <ProviderBadge provider={account.provider} />
          <div>
            <h3>{accountName(account)}</h3>
            <p className="storage-meta">{providerLabel(account.provider)}{account.email !== accountName(account) && ` · ${account.email}`}</p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={sync} disabled={!canSync} aria-label={`${busy ? 'Syncing quota for' : 'Sync quota for'} ${accountName(account)}`}>
          <RefreshCw size={15} className={cn(busy && 'animate-spin')} aria-hidden="true" />{busy ? 'Syncing…' : 'Sync quota'}
        </Button>
      </div>
      <StorageValues account={account} />
      {value != null && usage ? (
        <div>
          <div className="storage-row storage-meta"><span>{usage}</span>{overLimit && <span className="text-danger">Over limit</span>}</div>
          <div className={cn('storage-meter mt-1.5', value >= 80 ? 'storage-meter--full' : value >= 50 && 'storage-meter--near')}
            role="meter" aria-label={`Storage usage for ${accountName(account)}`} aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={value} aria-valuetext={overLimit ? `${usage}, over limit` : usage}>
            <span style={{ width: `${value}%` }} />
          </div>
        </div>
      ) : <p className={cn('storage-meta', overLimit && 'text-danger')}>{uncapped ? 'No 9Drive quota cap. Provider limits may still apply.' : overLimit ? 'Over limit' : 'Usage percentage unavailable.'}</p>}
      <p className="storage-meta">{lastSyncedAt ? <>Last synced <time dateTime={lastSyncedAt}>{formatDate(lastSyncedAt)}</time></> : 'Quota not yet synced.'}</p>
    </article>
  )
}

export function QuotaTrackerPage() {
  const { accounts, error, loading, refresh } = useStorageAccounts()
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const { connect, connecting } = useGoogleStorageConnect(setFeedback)
  const [provider, setProvider] = useState('')
  const [accountId, setAccountId] = useState('')
  const [policy, setPolicy] = useState<RoutingPolicy | null>(null)
  const [policyError, setPolicyError] = useState('')
  const [policyLoading, setPolicyLoading] = useState(true)
  const [policyFeedback, setPolicyFeedback] = useState<Feedback | null>(null)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policyRequest] = useState(createLatestDriveRequest)

  const loadPolicy = useCallback(() => {
    setPolicyLoading(true)
    return policyRequest.run(
      (signal) => apiFetch<{ policy: RoutingPolicy }>('/storage/routing-policy', { signal }),
      ({ policy }) => { setPolicy(policy); setPolicyError(''); setPolicyLoading(false) },
      (reason) => { setPolicyError(errorMessage(reason, 'Could not load upload routing.')); setPolicyLoading(false) },
    )
  }, [policyRequest])

  useEffect(() => {
    void loadPolicy()
    return () => policyRequest.cancel()
  }, [loadPolicy, policyRequest])

  useEffect(() => {
    if (!autoRefresh || loading || syncingId) return
    const timer = window.setTimeout(refresh, 35_000)
    return () => window.clearTimeout(timer)
  }, [autoRefresh, loading, refresh, syncingId])

  async function sync(account: ConnectedAccount) {
    setSyncingId(account.id)
    setFeedback(null)
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, { method: 'POST' })
      storageChanged()
      setFeedback({ text: `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`), error: true })
    } finally {
      setSyncingId(null)
    }
  }

  async function savePolicy(nextPolicy: RoutingPolicy) {
    if (policyLoading || savingPolicy) return
    setSavingPolicy(true)
    setPolicyFeedback(null)
    try {
      const data = await apiFetch<{ policy: RoutingPolicy }>('/storage/routing-policy', { method: 'PATCH', body: JSON.stringify(nextPolicy) })
      setPolicy(data.policy)
      setPolicyError('')
      setPolicyFeedback({ text: 'Upload routing updated.' })
    } catch (reason) {
      setPolicyFeedback({ text: errorMessage(reason, 'Could not update upload routing.'), error: true })
    } finally {
      setSavingPolicy(false)
    }
  }

  const providers = [...new Set(accounts?.map((account) => account.provider) ?? [])]
  const chosenProvider = providers.includes(provider) ? provider : ''
  const providerAccounts = (accounts ?? []).filter((account) => !chosenProvider || account.provider === chosenProvider)
  const chosenAccount = providerAccounts.some((account) => account.id === accountId) ? accountId : ''
  const visibleAccounts = providerAccounts.filter((account) => !chosenAccount || account.id === chosenAccount)
  const ordered = policy ? orderRoutingAccounts(accounts ?? [], policy.priorityAccountIds) : []
  const metrics = accounts?.length ? getWorkspaceMetrics(accounts) : null

  function moveAccount(index: number, direction: -1 | 1) {
    const target = index + direction
    if (!policy || target < 0 || target >= ordered.length || target >= 100 || index >= 100) return
    const ids = ordered.map((account) => account.id)
    const moved = ids[index]
    ids[index] = ids[target]
    ids[target] = moved
    void savePolicy({ mode: policy.mode, priorityAccountIds: ids.slice(0, 100) })
  }

  return (
    <div className="storage-page">
      <PageHeader title="Quota tracker" description="Review storage usage and choose where new uploads go."
        actions={<Link className="storage-main-link" to="/settings"><Settings2 size={17} aria-hidden="true" />Manage storage</Link>} />

      {metrics && (
        <section aria-labelledby="quota-overview">
          <h2 className="storage-section-head" id="quota-overview">Storage overview</h2>
          <div className="storage-panel storage-stack">
            <dl className="storage-overview">
              <div><dt>Used</dt><dd>{displayBytes(metrics.used)}</dd></div>
              <div><dt>Total limit</dt><dd>{metrics.uncapped ? 'Uncapped' : displayBytes(metrics.total)}</dd></div>
              <div><dt>Available</dt><dd>{metrics.uncapped ? 'No fixed limit' : displayBytes(metrics.available)}</dd></div>
              <div><dt>Accounts</dt><dd>{accounts?.length}</dd></div>
            </dl>
            {metrics.uncapped && <p className="storage-meta">At least one S3 bucket has no 9Drive quota cap. Its provider may still enforce limits.</p>}
          </div>
        </section>
      )}

      <section aria-labelledby="quota-accounts" className="storage-stack">
        <div className="storage-row">
          <h2 id="quota-accounts">Connected accounts</h2>
          <div className="storage-actions">
            <label className="storage-check storage-meta"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} />Auto-refresh</label>
            <Button type="button" variant="outline" size="sm" disabled={loading || Boolean(syncingId)} onClick={() => void refresh()}>
              <RefreshCw className={cn(loading && 'animate-spin')} size={15} aria-hidden="true" />{loading ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>
        </div>
        {error && <StorageNotice feedback={{ text: error, error: true }} />}
        <StorageNotice feedback={feedback} />
        {accounts === null ? (loading && <Skeleton label="Loading connected storage…" />) : accounts.length === 0 ? (
          <div className="storage-panel storage-stack">
            <div className="storage-identity"><ProviderBadge provider="" /><div><h3>No connected storage yet</h3><p className="storage-muted">Connect an S3-compatible bucket or, if enabled on this server, Google Drive.</p></div></div>
          </div>
        ) : (
          <>
            <div className="storage-controls">
              <div className="storage-field"><label htmlFor="quota-provider">Provider</label><select id="quota-provider" value={chosenProvider} onChange={(event) => { setProvider(event.target.value); setAccountId('') }}>
                <option value="">All providers</option>{providers.map((item) => <option key={item} value={item}>{providerLabel(item)}</option>)}
              </select></div>
              <div className="storage-field"><label htmlFor="quota-account">Account</label><select id="quota-account" value={chosenAccount} onChange={(event) => setAccountId(event.target.value)}>
                <option value="">All accounts</option>{providerAccounts.map((account) => <option key={account.id} value={account.id}>{accountName(account)}{account.email !== accountName(account) ? ` · ${account.email}` : ''}</option>)}
              </select></div>
            </div>
            <div className="storage-columns">{visibleAccounts.map((account) => <AccountQuota key={account.id} account={account} busy={syncingId === account.id} canSync={!syncingId} sync={() => void sync(account)} />)}</div>
          </>
        )}
        <div className="storage-actions">
          <Button type="button" size="sm" variant="ghost" onClick={connect} disabled={connecting}><Link2 size={16} aria-hidden="true" />{connecting ? 'Opening Google…' : 'Connect Google Drive'}</Button>
          <span className="storage-meta">Optional · requires server setup</span>
        </div>
      </section>

      <section aria-labelledby="quota-routing">
        <div className="storage-section-head"><h2 id="quota-routing">Upload routing</h2><p className="storage-muted">Applies to new uploads when you don’t choose a destination.</p></div>
        <div className="storage-panel storage-stack">
          {policyError && <div className="storage-row"><StorageNotice feedback={{ text: policyError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={loadPolicy} disabled={policyLoading || savingPolicy}>Retry routing</Button></div>}
          {!policy && policyLoading && <Skeleton count={1} label="Loading routing preferences…" />}
          {policy && <>
            <div className="storage-controls"><div className="storage-field"><label htmlFor="quota-routing-mode">Routing mode</label><select id="quota-routing-mode" value={policy.mode} aria-describedby="quota-routing-description" disabled={savingPolicy || policyLoading} onChange={(event) => void savePolicy({ ...policy, mode: event.target.value as RoutingMode })}>
              <option value="most_available">Most available</option><option value="round_robin">Round robin</option><option value="priority">Priority order</option>
            </select></div></div>
            <p id="quota-routing-description" className="storage-meta">{modeDescription[policy.mode]}</p>
            {savingPolicy && <p className="storage-meta" role="status">Saving routing preferences…</p>}
            <StorageNotice feedback={policyFeedback} />
            {policy.mode !== 'most_available' && (ordered.length > 0 ? (
              <><ol className="storage-list" aria-label="Upload account order">
                {ordered.map((account, index) => (
                  <li key={account.id} className="storage-row">
                    <div className="storage-identity items-center"><span className="storage-rank" aria-hidden="true">{index + 1}</span><ProviderBadge provider={account.provider} /><div><h3>{accountName(account)}</h3><p className="storage-meta">{providerLabel(account.provider)}</p></div></div>
                    <div className="storage-actions">
                      <Button type="button" variant="outline" size="sm" aria-label={`Move ${accountName(account)} up`} onClick={() => moveAccount(index, -1)} disabled={savingPolicy || policyLoading || index === 0 || index >= 100}><ArrowUp size={14} aria-hidden="true" />Up</Button>
                      <Button type="button" variant="outline" size="sm" aria-label={`Move ${accountName(account)} down`} onClick={() => moveAccount(index, 1)} disabled={savingPolicy || policyLoading || index === ordered.length - 1 || index >= 99}><ArrowDown size={14} aria-hidden="true" />Down</Button>
                    </div>
                  </li>
                ))}
              </ol>{ordered.length > 100 && <p className="storage-meta">Up to 100 accounts can be ordered manually. The remaining accounts follow oldest first.</p>}</>
            ) : accounts?.length === 0 && <p className="storage-meta">Connect storage to set its order.</p>)}
          </>}
        </div>
      </section>
    </div>
  )
}
