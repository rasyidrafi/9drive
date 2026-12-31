import { Select } from '@/components/ui/select'
import { loadRoutingPolicy, modeDescription, routingPath, type RoutingPolicy } from '@/modules/storage/routing'
import { useCallback, useEffect, useState } from 'react'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { ArrowDown, ArrowUp, Link2, RefreshCw, Settings2 } from 'lucide-react'
import { Link, useLocation } from 'react-router'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { accountName, getWorkspaceMetrics, orderRoutingAccounts, providerLabel, usageShares, type ConnectedAccount } from '@/modules/storage/metrics'
import { AccountQuota } from '@/modules/storage/quota-account'
import { QuotaFilters, useQuotaFilters } from '@/modules/storage/quota-filters'
import { storageChanged, useGoogleStorageConnect, useStorageAccounts } from '@/modules/storage/storage-connections'
import { errorMessage, useStorageToast } from '@/modules/storage/storage-feedback'
import { displayBytes } from '@/modules/storage/storage-format'
import { ProviderBadge, StorageNotice } from '@/modules/storage/storage-ui'

const AUTO_REFRESH_INTERVAL_MS = 35_000
const MAX_ROUTING_PRIORITY_ACCOUNTS = 100
const MAX_QUOTA_SKELETON_ROWS = 10
const CHART_SWATCH_PX = 10
const PROVIDER_BADGE_PX = 22
const GOLDEN_ANGLE_DEGREES = 137.5
const FULL_TURN_DEGREES = 360
const SHARE_COLORS = ['var(--accent)', '#c68b37', '#709da9', '#a57489', '#8373af']
type ReportStorage = ReturnType<typeof useStorageToast>['report']

function shareColor(index: number) {
  return SHARE_COLORS.at(index) ?? `hsl(${(index * GOLDEN_ANGLE_DEGREES) % FULL_TURN_DEGREES} 40% 49%)`
}

function useRoutingPolicy(report: ReportStorage) {
  const [policy, setPolicy] = useState<RoutingPolicy | null>(null)
  const [policyError, setPolicyError] = useState('')
  const [policyLoading, setPolicyLoading] = useState(true)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policyRequest] = useState(createLatestDriveRequest)

  const loadPolicy = useCallback(() => {
    setPolicyLoading(true)
    return policyRequest.run({
      load: (signal) => loadRoutingPolicy(routingPath, signal),
      onSuccess: ({ policy }) => { setPolicy(policy); setPolicyError(''); setPolicyLoading(false) },
      onError: (reason) => { setPolicyError(errorMessage(reason, 'Could not load upload routing.')); setPolicyLoading(false) },
    })
  }, [policyRequest])

  useEffect(() => {
    void loadPolicy()
    return () => policyRequest.cancel()
  }, [loadPolicy, policyRequest])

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
  return { policy, policyError, policyLoading, disabled: savingPolicy || policyLoading, loadPolicy, savePolicy }
}

function useQuotaSync({ loading, refresh, report }: Pick<ReturnType<typeof useStorageAccounts>, 'loading' | 'refresh'> & { report: ReportStorage }) {
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  useEffect(() => {
    if (!autoRefresh || loading || syncingId !== null) return
    const timer = window.setTimeout(refresh, AUTO_REFRESH_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [autoRefresh, loading, refresh, syncingId])

  async function sync(account: ConnectedAccount) {
    setSyncingId(account.id)
    try {
      const { auditQueued } = await apiFetch<{ auditQueued?: boolean }>(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, { method: 'POST' })
      storageChanged()
      report({ text: auditQueued ? `Quota audit queued for ${accountName(account)}.` : `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      report({ text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`), error: true })
    } finally {
      setSyncingId(null)
    }
  }
  return { autoRefresh, setAutoRefresh, syncingId, sync }
}

function QuotaAccounts({ storage, report }: { storage: ReturnType<typeof useStorageAccounts>; report: ReportStorage }) {
  const { accounts, error, loading, refresh } = storage
  const { autoRefresh, setAutoRefresh, syncingId, sync } = useQuotaSync({ loading, refresh, report })
  const { connect, connecting } = useGoogleStorageConnect(report)
  return <section aria-labelledby="quota-accounts" className="storage-stack">
    <div className="storage-row">
      <h2 id="quota-accounts">Connected accounts</h2>
      <div className="storage-actions">
        <label className="storage-check storage-meta"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} />Auto-refresh</label>
        <Button type="button" variant="ghost" title="Refresh" aria-label="Refresh storage" size="icon" disabled={syncingId !== null} loading={loading} onClick={() => void refresh()}>
          <RefreshCw size={15} aria-hidden="true" />
        </Button>
      </div>
    </div>
    {error !== '' && <StorageNotice feedback={{ text: error, error: true }} />}
    <QuotaBreakdown accounts={accounts} loading={loading} syncingId={syncingId} sync={sync} />
    <div className="storage-actions quota-connect">
      <Button type="button" size="sm" variant="ghost" onClick={() => void connect()} loading={connecting}><Link2 size={16} aria-hidden="true" />Connect Google Drive</Button>
    </div>
  </section>
}

function QuotaLoading({ slots }: { slots: number }) {
  if (slots === 0) return <LoadingRegion label="Loading accounts…" className="storage-identity"><Bone w={22} h={24} /><Lines /></LoadingRegion>
  const chart = slots > 1
  const iconSize = chart ? CHART_SWATCH_PX : PROVIDER_BADGE_PX
  return <LoadingRegion label="Loading connected storage…" className="storage-stack">
    {chart && <Bone w={124} h={20} />}
    <div className="quota-breakdown" data-chart={chart}>
      {chart ? <div className="quota-total bg-inset"><div><Bone w="70%" h={18} /></div></div> : <Bone w={205} h={41} />}
      <div>{chart && <Bone w={160} h={21} />}
        {Array.from({ length: Math.min(slots, MAX_QUOTA_SKELETON_ROWS) }, (_slot, index) => <div key={index} className="quota-line quota-account">
          <Bone w={iconSize} h={iconSize} /><Bone w="30%" h={14} /><Bone className="ml-auto" w={70} h={14} /><Bone w={36} h={16} />
        </div>)}
      </div>
    </div><Bone w={270} h={20} />
  </LoadingRegion>
}

function workspaceLimit(metrics: ReturnType<typeof getWorkspaceMetrics>, count: number) {
  if (metrics.uncapped) return count === 1 ? 'No 9Drive cap. Provider limits may apply.' : 'At least one S3 bucket has no 9Drive cap. Provider limits may apply.'
  return `${count > 1 ? `Total limit: ${displayBytes(metrics.total)} · ` : ''}Available: ${displayBytes(metrics.available)}`
}

function QuotaBreakdown({ accounts, loading, syncingId, sync }: {
  accounts: ConnectedAccount[] | null; loading: boolean; syncingId: string | null; sync: (account: ConnectedAccount) => Promise<void>
}) {
  const slots = useLayoutCount('storage-accounts', { resolved: accounts?.length, fallback: 1 })
  const filters = useQuotaFilters(accounts ?? [])
  if (accounts === null) return loading ? <QuotaLoading slots={slots} /> : null
  if (accounts.length === 0) return <div className="storage-stack">
    <div className="storage-identity"><ProviderBadge provider="" /><div><h3>No connected storage yet</h3><p className="storage-muted">Connect an S3-compatible bucket for uploads. Google Drive can also be connected if enabled on this server.</p></div></div>
  </div>
  const { visibleAccounts } = filters
  const metrics = getWorkspaceMetrics(visibleAccounts)
  const gradient = usageShares(visibleAccounts).map(({ start, end }, index) => `${shareColor(index)} ${start}% ${end}%`).join(', ')
  const chart = gradient !== ''
  return <>
    {accounts.length > 1 && <QuotaFilters count={accounts.length} filters={filters} />}
    <div className="quota-breakdown" data-chart={chart}>
      <div className="quota-total" style={chart ? { background: `conic-gradient(${gradient})` } : undefined}>
        <div><strong>{displayBytes(metrics.used)}</strong><span>{metrics.used === null ? 'usage' : 'used'}</span></div>
      </div>
      <div className="storage-min">
        {chart && <h3>Share of storage used</h3>}
        <ul>{visibleAccounts.map((account, index) => <AccountQuota key={account.id} account={account}
          color={chart ? shareColor(index) : undefined} showUsed={visibleAccounts.length > 1}
          busy={syncingId === account.id} canSync={syncingId === null} sync={() => void sync(account)} />)}</ul>
      </div>
    </div>
    <p className="storage-meta">{workspaceLimit(metrics, visibleAccounts.length)}</p>
  </>
}

const ROUTING_DESCRIPTIONS = new Map(Object.entries(modeDescription))
const ROUTING_MODES = [['most_available', 'Most available'], ['round_robin', 'Round robin'], ['priority', 'Priority order']] as const

function RoutingModeSelect({ policy, disabled, savePolicy }: {
  policy: RoutingPolicy; disabled: boolean; savePolicy: (policy: RoutingPolicy) => Promise<void>
}) {
  return <label className="storage-field"><span className="sr-only">Routing mode</span>
    <Select variant="sm" width="full" id="quota-routing-mode" value={policy.mode} aria-describedby="quota-routing-description" disabled={disabled}
      onChange={event => {
        const option = ROUTING_MODES.find(([mode]) => mode === event.target.value)
        if (option) void savePolicy({ ...policy, mode: option[0] })
      }}>
      {ROUTING_MODES.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
    </Select>
  </label>
}

function RoutingPreferences({ accounts, accountsLoaded, report }: {
  accounts: ConnectedAccount[] | null; accountsLoaded: boolean; report: ReportStorage
}) {
  const { policy, policyError, policyLoading, disabled, loadPolicy, savePolicy } = useRoutingPolicy(report)
  const hash = useLocation().hash
  const shouldFocus = hash === '#quota-routing' && accountsLoaded && !policyLoading
  useEffect(() => {
    if (shouldFocus) document.getElementById('quota-routing')?.focus()
  }, [shouldFocus])
  return <section aria-labelledby="quota-routing">
    <div className="storage-row">
      <div><h2 id="quota-routing" tabIndex={-1}>Upload routing</h2>
        {policy && <p id="quota-routing-description" className="storage-meta">{ROUTING_DESCRIPTIONS.get(policy.mode)}</p>}
      </div>
      {policy ? <RoutingModeSelect policy={policy} disabled={disabled} savePolicy={savePolicy} />
        : policyLoading && <div className="w-44"><LoadingRegion label="Loading routing preferences…"><Bone h={34} /></LoadingRegion></div>}
    </div>
    <div className="storage-stack">
      {policyError !== '' && <div className="storage-row"><StorageNotice feedback={{ text: policyError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={() => void loadPolicy()} disabled={disabled}>Retry routing</Button></div>}
      {policy && policy.mode !== 'most_available' && accounts !== null && <RoutingOrder accounts={accounts} policy={policy} disabled={disabled} savePolicy={savePolicy} />}
    </div>
  </section>
}

function RoutingOrder({ accounts, policy, disabled, savePolicy }: {
  accounts: ConnectedAccount[]; policy: RoutingPolicy; disabled: boolean; savePolicy: (policy: RoutingPolicy) => Promise<void>
}) {
  const s3Accounts = accounts.filter(account => account.provider === 's3')
  if (s3Accounts.length === 0) return <p className="storage-meta">Connect S3 storage to set its upload order.</p>
  const ordered = orderRoutingAccounts(s3Accounts, policy.priorityAccountIds)
  const movableCount = Math.min(ordered.length, MAX_ROUTING_PRIORITY_ACCOUNTS)
  return <><ol className="storage-list" aria-label="Upload account order">
    {ordered.map((account, index) => {
      const canMoveUp = !disabled && index > 0 && index < movableCount
      const canMoveDown = !disabled && index + 1 < movableCount
      function move(target: number) {
        if (target < 0 || target >= movableCount || index >= movableCount) return
        const ids = ordered.slice(0, movableCount).map(item => item.id)
        ids.splice(index, 1)
        ids.splice(target, 0, account.id)
        void savePolicy({ mode: policy.mode, priorityAccountIds: ids })
      }
      return <li key={account.id} className="storage-row">
        <div className="storage-identity items-center"><span className="storage-rank" aria-hidden="true">{index + 1}</span><ProviderBadge provider={account.provider} /><div><h3>{accountName(account)}</h3><p className="storage-meta">{providerLabel(account.provider)}</p></div></div>
        <div className="storage-actions">
          <Button type="button" variant="outline" size="sm" aria-label={`Move ${accountName(account)} up`} onClick={() => move(index - 1)} disabled={!canMoveUp}><ArrowUp size={14} aria-hidden="true" />Up</Button>
          <Button type="button" variant="outline" size="sm" aria-label={`Move ${accountName(account)} down`} onClick={() => move(index + 1)} disabled={!canMoveDown}><ArrowDown size={14} aria-hidden="true" />Down</Button>
        </div>
      </li>
    })}
  </ol>{ordered.length > MAX_ROUTING_PRIORITY_ACCOUNTS && <p className="storage-meta">Up to {MAX_ROUTING_PRIORITY_ACCOUNTS} accounts can be ordered manually. The remaining accounts follow oldest first.</p>}</>
}

export function QuotaTrackerPage() {
  const storage = useStorageAccounts()
  const { toast, report } = useStorageToast()
  return <div className="storage-page quota-page">
    <PageHeader title="Quota tracker" actions={<Link className="storage-main-link" to="/settings#storage"><Settings2 size={16} aria-hidden="true" />Manage storage</Link>} />
    {toast}
    <QuotaAccounts storage={storage} report={report} />
    <RoutingPreferences accounts={storage.accounts} accountsLoaded={storage.accounts !== null || storage.error !== ''} report={report} />
  </div>
}
