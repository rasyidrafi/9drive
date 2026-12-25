import { loadRoutingPolicy, modeDescription, routingPath, type RoutingMode, type RoutingPolicy } from '@/modules/storage/routing'
import { useCallback, useEffect, useId, useState } from 'react'
import { Bone, Lines, LoadingRegion, useLayoutCount } from '@/components/ui/skeleton'
import { ArrowDown, ArrowUp, ChevronDown, Link2, RefreshCw, Settings2 } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { cn } from '@/lib/utils'
import { accountName, getAccountMetrics, getWorkspaceMetrics, orderRoutingAccounts, providerLabel, usageShares, type ConnectedAccount } from '@/modules/storage/metrics'
import { displayBytes, errorMessage, ProviderBadge, storageChanged, StorageNotice, useGoogleStorageConnect, useStorageAccounts, useStorageToast } from '@/modules/storage/storage-ui'

function shareColor(index: number) {
  return ['var(--accent)', '#c68b37', '#709da9', '#a57489', '#8373af'][index] ?? `hsl(${(index * 137.5) % 360} 40% 49%)`
}

function AccountQuota({ account, busy, canSync, sync, color, showUsed }: {
  account: ConnectedAccount; busy: boolean; canSync: boolean; sync: () => void; color?: string; showUsed: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const { uncapped, percent, overLimit, used, total, available } = getAccountMetrics(account)
  const value = percent == null ? null : Math.min(100, Math.max(0, percent))
  const usage = percent == null ? null : `${percent > 0 && percent < 1 ? '<1' : percent.toLocaleString(undefined, { maximumFractionDigits: 1 })}% used`
  const lastSyncedAt = account.storageAccount?.lastSyncedAt
  return (
    <li className="quota-account">
      <div className="quota-line">
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
          {color ? <span className="quota-dot" style={{ background: color }} /> : <ProviderBadge provider={account.provider} />}
          <span>{accountName(account)}</span>
          <ChevronDown size={14} className={expanded ? 'rotate-180' : ''} aria-hidden="true" />
        </button>
        <span className={cn('quota-number', overLimit && 'text-danger')}>
          {showUsed ? displayBytes(used) : uncapped ? 'Uncapped' : total === null ? 'Limit unknown' : `${displayBytes(total)} limit`}
          {overLimit && <small>Over limit</small>}
        </span>
        <Button type="button" variant="ghost" size="icon" title="Sync quota" onClick={sync} disabled={!canSync}
          aria-label={`${busy ? 'Syncing quota for' : 'Sync quota for'} ${accountName(account)}`}>
          <RefreshCw size={15} className={cn(busy && 'animate-spin')} aria-hidden="true" />
        </Button>
      </div>
      <div hidden={!expanded} id={id}>
        <div className="quota-detail storage-meta">
          <p>{providerLabel(account.provider)}{account.email !== accountName(account) && ` · ${account.email}`}</p>
          {!uncapped && <p>Limit: {displayBytes(total)} · Available: {displayBytes(available)}</p>}
          {value != null && usage ? (
            <div>
              <div className="storage-row storage-meta"><span>{usage}</span>{overLimit && <span className="text-danger">Over limit</span>}</div>
              <div className={cn('storage-meter mt-1.5', value >= 80 ? 'storage-meter--full' : value >= 50 && 'storage-meter--near')}
                role="meter" aria-label={`Storage usage for ${accountName(account)}`} aria-valuemin={0} aria-valuemax={100}
                aria-valuenow={value} aria-valuetext={overLimit ? `${usage}, over limit` : usage}>
                <span style={{ width: `${value}%` }} />
              </div>
            </div>
          ) : uncapped && showUsed ? <p>Uncapped</p> : null}
          <p className="storage-meta">{lastSyncedAt ? <>Last synced <time dateTime={lastSyncedAt}>{formatDate(lastSyncedAt)}</time></> : 'Quota not yet synced.'}</p>
        </div>
      </div>
    </li>
  )
}

export function QuotaTrackerPage() {
  const { accounts, error, loading, refresh } = useStorageAccounts()
  const slots = useLayoutCount('storage-accounts', accounts?.length, 1)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const { toast, report } = useStorageToast()
  const { connect, connecting } = useGoogleStorageConnect(report)
  const [provider, setProvider] = useState('')
  const [accountId, setAccountId] = useState('')
  const [policy, setPolicy] = useState<RoutingPolicy | null>(null)
  const [policyError, setPolicyError] = useState('')
  const [policyLoading, setPolicyLoading] = useState(true)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policyRequest] = useState(createLatestDriveRequest)

  const loadPolicy = useCallback(() => {
    setPolicyLoading(true)
    return policyRequest.run(
      (signal) => loadRoutingPolicy(routingPath, signal),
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
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, { method: 'POST' })
      storageChanged()
      report({ text: `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      report({ text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`), error: true })
    } finally {
      setSyncingId(null)
    }
  }

  async function savePolicy(nextPolicy: RoutingPolicy) {
    if (policyLoading || savingPolicy) return
    setSavingPolicy(true)
    try {
      const data = await apiFetch<{ policy: RoutingPolicy }>(routingPath, { method: 'PATCH', body: JSON.stringify(nextPolicy) })
      setPolicy(data.policy)
      setPolicyError('')
      report({ text: 'Upload routing updated.' })
    } catch (reason) {
      report({ text: errorMessage(reason, 'Could not update upload routing.'), error: true })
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
  const metrics = getWorkspaceMetrics(visibleAccounts)
  const shares = usageShares(visibleAccounts)
  const gradient = shares.map(({ start, end }, index) => `${shareColor(index)} ${start}% ${end}%`).join(', ')
  const hash = useLocation().hash
  const accountsLoaded = accounts !== null || !!error
  useEffect(() => {
    if (hash === '#quota-routing' && accountsLoaded && !policyLoading) {
      document.getElementById('quota-routing')?.focus()
    }
  }, [hash, accountsLoaded, policyLoading])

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
    <div className="storage-page quota-page">
      <PageHeader title="Quota tracker" actions={<Link className="storage-main-link" to="/settings#storage"><Settings2 size={16} aria-hidden="true" />Manage storage</Link>} />
      {toast}
      <section aria-labelledby="quota-accounts" className="storage-stack">
        <div className="storage-row">
          <h2 id="quota-accounts">Connected accounts</h2>
          <div className="storage-actions">
            <label className="storage-check storage-meta"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} />Auto-refresh</label>
            <Button type="button" variant="ghost" title="Refresh" aria-label="Refresh storage" size="icon" disabled={loading || Boolean(syncingId)} onClick={() => void refresh()}>
              <RefreshCw className={cn(loading && 'animate-spin')} size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>
        {error && <StorageNotice feedback={{ text: error, error: true }} />}
        {accounts === null ? (loading && (slots ? <LoadingRegion label="Loading connected storage…" className="storage-stack">
            {slots > 1 && <Bone w={124} h={20} />}
            <div className="quota-breakdown" data-chart={slots > 1}>
              {slots > 1 ? <div className="quota-total bg-inset"><div><Bone w="70%" h={18} /></div></div> : <Bone w={205} h={41} />}
              <div>{slots > 1 && <Bone w={160} h={21} />}
                {Array.from({ length: Math.min(slots, 10) }, (_, i) => <div key={i} className="quota-line quota-account">
                  <Bone w={slots > 1 ? 10 : 22} h={slots > 1 ? 10 : 22} /><Bone w="30%" h={14} />
                  <Bone className="ml-auto" w={70} h={14} /><Bone w={36} h={16} />
                </div>)}
              </div>
            </div>
            <Bone w={270} h={20} />
          </LoadingRegion> : <LoadingRegion label="Loading accounts…" className="storage-identity"><Bone w={22} h={24} /><Lines /></LoadingRegion>)) : accounts.length === 0 ? (
          <div className="storage-stack">
            <div className="storage-identity"><ProviderBadge provider="" /><div><h3>No connected storage yet</h3><p className="storage-muted">Connect an S3-compatible bucket or, if enabled on this server, Google Drive.</p></div></div>
          </div>
        ) : (
          <>
            {accounts.length > 1 && <details className="quota-filters">
              <summary>{chosenProvider || chosenAccount ? `Filtered · ${visibleAccounts.length} of ${accounts.length} accounts` : 'Filter accounts'}</summary>
              <div className="storage-controls">
                <div className="storage-field"><label htmlFor="quota-provider">Provider</label><select id="quota-provider" value={chosenProvider} onChange={(event) => { setProvider(event.target.value); setAccountId('') }}>
                  <option value="">All providers</option>{providers.map((item) => <option key={item} value={item}>{providerLabel(item)}</option>)}
                </select></div>
                <div className="storage-field"><label htmlFor="quota-account">Account</label><select id="quota-account" value={chosenAccount} onChange={(event) => setAccountId(event.target.value)}>
                  <option value="">All accounts</option>{providerAccounts.map((account) => <option key={account.id} value={account.id}>{accountName(account)}{account.email !== accountName(account) ? ` · ${account.email}` : ''}</option>)}
                </select></div>
              </div>
            </details>}
            <div className="quota-breakdown" data-chart={!!gradient}>
              <div className="quota-total" style={gradient ? { background: `conic-gradient(${gradient})` } : undefined}>
                <div><strong>{displayBytes(metrics.used)}</strong><span>{metrics.used === null ? 'usage' : 'used'}</span></div>
              </div>
              <div className="storage-min">
                {gradient && <h3>Share of storage used</h3>}
                <ul>{visibleAccounts.map((account, index) => <AccountQuota key={account.id} account={account}
                  color={gradient ? shareColor(index) : undefined} showUsed={visibleAccounts.length > 1}
                  busy={syncingId === account.id} canSync={!syncingId} sync={() => void sync(account)} />)}</ul>
              </div>
            </div>
            <p className="storage-meta">{metrics.uncapped
              ? (visibleAccounts.length === 1 ? 'No 9Drive cap. Provider limits may apply.' : 'At least one S3 bucket has no 9Drive cap. Provider limits may apply.')
              : `${visibleAccounts.length > 1 ? `Total limit: ${displayBytes(metrics.total)} · ` : ''}Available: ${displayBytes(metrics.available)}`}</p>
          </>
        )}
        <div className="storage-actions quota-connect">
          <Button type="button" size="sm" variant="ghost" onClick={connect} disabled={connecting}><Link2 size={16} aria-hidden="true" />{connecting ? 'Opening Google…' : 'Connect Google Drive'}</Button>
        </div>
      </section>

      <section aria-labelledby="quota-routing">
        <div className="storage-row">
          <div><h2 id="quota-routing" tabIndex={-1}>Upload routing</h2>
            {policy && <p id="quota-routing-description" className="storage-meta">{modeDescription[policy.mode]}</p>}
          </div>
          {!policy && policyLoading && <div className="w-44"><LoadingRegion label="Loading routing preferences…"><Bone h={34} /></LoadingRegion></div>}
          {policy && <label className="storage-field"><span className="sr-only">Routing mode</span>
            <select id="quota-routing-mode" value={policy.mode} aria-describedby="quota-routing-description" disabled={savingPolicy || policyLoading}
              onChange={event => void savePolicy({ ...policy, mode: event.target.value as RoutingMode })}>
              <option value="most_available">Most available</option><option value="round_robin">Round robin</option><option value="priority">Priority order</option>
            </select>
          </label>}
        </div>
        <div className="storage-stack">
          {policyError && <div className="storage-row"><StorageNotice feedback={{ text: policyError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={loadPolicy} disabled={policyLoading || savingPolicy}>Retry routing</Button></div>}
          {policy && <>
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
