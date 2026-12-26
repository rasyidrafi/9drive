import { useId, useState } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatDate } from '@/lib/api'
import { cn } from '@/lib/utils'
import { accountName, getAccountMetrics, providerLabel, type ConnectedAccount } from './metrics'
import { displayBytes } from './storage-format'
import { ProviderBadge } from './storage-ui'

const FULL_PERCENT = 100
const NEAR_QUOTA_PERCENT = 50
const HIGH_QUOTA_PERCENT = 80
type AccountMetrics = ReturnType<typeof getAccountMetrics>

function quotaAmount({ used, uncapped, total }: AccountMetrics, showUsed: boolean) {
  if (showUsed) return displayBytes(used)
  if (uncapped) return 'Uncapped'
  return total === null ? 'Limit unknown' : `${displayBytes(total)} limit`
}

function QuotaMeter({ percent, overLimit, label }: { percent: number; overLimit: boolean; label: string }) {
  const value = Math.min(FULL_PERCENT, Math.max(0, percent))
  const usage = `${percent > 0 && percent < 1 ? '<1' : percent.toLocaleString(undefined, { maximumFractionDigits: 1 })}% used`
  return <div>
    <div className="storage-row storage-meta"><span>{usage}</span>{overLimit && <span className="text-danger">Over limit</span>}</div>
    <meter className="sr-only" min={0} max={FULL_PERCENT} value={value} aria-label={`Storage usage for ${label}`}
      aria-valuetext={overLimit ? `${usage}, over limit` : usage} />
    <div aria-hidden="true" className={cn('storage-meter mt-1.5', value >= HIGH_QUOTA_PERCENT ? 'storage-meter--full' : value >= NEAR_QUOTA_PERCENT && 'storage-meter--near')}>
      <span style={{ width: `${value}%` }} />
    </div>
  </div>
}

function QuotaDetails({ account, metrics, showUsed }: { account: ConnectedAccount; metrics: AccountMetrics; showUsed: boolean }) {
  const { uncapped, percent, overLimit, total, available } = metrics
  const lastSyncedAt = account.storageAccount?.lastSyncedAt ?? ''
  const name = accountName(account)
  return <div className="quota-detail storage-meta">
    <p>{providerLabel(account.provider)}{account.email !== name && ` · ${account.email}`}</p>
    {!uncapped && <p>Limit: {displayBytes(total)} · Available: {displayBytes(available)}</p>}
    {percent !== null ? <QuotaMeter percent={percent} overLimit={overLimit} label={name} /> : uncapped && showUsed && <p>Uncapped</p>}
    <p className="storage-meta">{lastSyncedAt !== '' ? <>Last synced <time dateTime={lastSyncedAt}>{formatDate(lastSyncedAt)}</time></> : 'Quota not yet synced.'}</p>
  </div>
}

export function AccountQuota({ account, busy, canSync, sync, color, showUsed }: {
  account: ConnectedAccount; busy: boolean; canSync: boolean; sync: () => void; color?: string; showUsed: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const metrics = getAccountMetrics(account)
  return (
    <li className="quota-account">
      <div className="quota-line">
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
          {color !== undefined ? <span className="quota-dot" style={{ background: color }} /> : <ProviderBadge provider={account.provider} />}
          <span>{accountName(account)}</span>
          <ChevronDown size={14} className={expanded ? 'rotate-180' : ''} aria-hidden="true" />
        </button>
        <span className={cn('quota-number', metrics.overLimit && 'text-danger')}>
          {quotaAmount(metrics, showUsed)}{metrics.overLimit && <small>Over limit</small>}
        </span>
        <Button type="button" variant="ghost" size="icon" title="Sync quota" onClick={sync} disabled={!canSync}
          aria-label={`${busy ? 'Syncing quota for' : 'Sync quota for'} ${accountName(account)}`}>
          <RefreshCw size={15} className={cn(busy && 'animate-spin')} aria-hidden="true" />
        </Button>
      </div>
      <div hidden={!expanded} id={id}>
        <QuotaDetails account={account} metrics={metrics} showUsed={showUsed} />
      </div>
    </li>
  )
}
