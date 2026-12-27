import { useVisited } from './settings-panel'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { apiFetch, formatDate } from '@/lib/api'
import { SettingsDetailHeader } from './detail'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { createSystemHealthLoader, errorRateLabel, formatHealthCount, formatUptime, type SystemHealth } from './system-health'
import './system-health.css'

const healthMetricNames = ['uptime', 'requests', 'errors', 'database', 'storage', 'unhealthy', 'stale']

function SystemHealthMetrics({ data }: { data: SystemHealth }) {
  const errorRate = data.requests > 0 && data.errors > 0 ? errorRateLabel(data.requests, data.errors) : null
  const storageCount = (value: number) => data.storageUnavailable === true ? 'Unavailable' : formatHealthCount(value)
  return <dl className="system-health-grid" aria-label="Current system diagnostics">
    <div><dt>Uptime</dt><dd>{formatUptime(data.uptimeSeconds)}</dd></div>
    <div><dt>Requests</dt><dd>{formatHealthCount(data.requests)}</dd></div>
    <div><dt>Errors</dt><dd data-tone={data.errors > 0 ? 'bad' : undefined}>{formatHealthCount(data.errors)}{errorRate !== null && <span className="storage-meta"> ({errorRate})</span>}</dd></div>
    <div><dt>Database</dt><dd data-tone={data.database === 'error' ? 'bad' : undefined}>{data.database === 'ok' ? 'Connected' : 'Unavailable'}</dd></div>
    <div><dt>Connected storage</dt><dd>{storageCount(data.storage.connected)}</dd></div>
    <div><dt>Unhealthy</dt><dd data-tone={data.storage.unhealthy > 0 ? 'bad' : undefined}>{storageCount(data.storage.unhealthy)}</dd></div>
    <div><dt>Stale</dt><dd>{storageCount(data.storage.stale)}</dd></div>
  </dl>
}

function RecentHealthErrors({ errors }: { errors: SystemHealth['recentErrors'] }) {
  if (errors.length === 0) return null
  const occurrences = new Map<string, number>()
  return <>
    <h4 className="font-semibold">Recent errors</h4>
    <ul className="system-health-errors">
      {errors.map(item => {
        const identity = JSON.stringify([item.at, item.requestId, item.method, item.route, item.status])
        const occurrence = (occurrences.get(identity) ?? 0) + 1
        occurrences.set(identity, occurrence)
        return <li key={`${identity}:${occurrence}`}>
          <span className="system-health-status">{formatHealthCount(item.status)}</span>
          <span>{item.method}</span>
          <span className="system-health-route">{item.route}</span>
          {item.at !== '' && <time className="storage-meta" dateTime={item.at}>{formatDate(item.at)}</time>}
          <span className="system-health-request">Request {item.requestId}</span>
        </li>
      })}
    </ul>
  </>
}

function SystemHealthLoading() {
  return <LoadingRegion label="Checking system health…" className="storage-stack">
    <Bone w={270} h={21} />
    <div className="system-health-grid">{healthMetricNames.map(metric => <Lines key={metric} />)}</div>
  </LoadingRegion>
}

function SystemHealthStatus({ status, checkedAt }: { status: SystemHealth['status']; checkedAt: string | null }) {
  return <div className="storage-actions" role="status">
    {status === 'ok' ? <CheckCircle2 className="text-accent" size={16} /> : <AlertCircle className="text-danger" size={16} />}
    <strong>{status === 'ok' ? 'Operating normally' : 'Degraded'}</strong>
    {checkedAt !== null && checkedAt !== '' && <span className="storage-meta">Checked <time dateTime={checkedAt}>{formatDate(checkedAt)}</time></span>}
  </div>
}

function SystemHealthReport({ data, loading, checkedAt }: { data: SystemHealth; loading: boolean; checkedAt: string | null }) {
  return <div className="storage-stack" aria-busy={loading}>
    <SystemHealthStatus status={data.status} checkedAt={checkedAt} />
    <SystemHealthMetrics data={data} />
    <div className="storage-stack">
      <details className="storage-meta"><summary>About these metrics</summary>
        Counts reset on restart. Storage covers the 500 latest connections. Stale means no quota sync in 15 minutes.
      </details>
      <RecentHealthErrors errors={data.recentErrors} />
    </div>
  </div>
}

export function SystemHealthSettings({ active }: { active: boolean }) {
  const visited = useVisited(active)
  const [loader] = useState(() => createSystemHealthLoader((signal) => apiFetch('/system/health', { signal })))
  const snapshot = useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot)
  const { phase, data, error, checkedAt } = snapshot
  const loading = phase === 'idle' || phase === 'loading'

  useEffect(() => {
    if (!visited) return
    void loader.refresh()
    return () => loader.cancel()
  }, [visited, loader])

  return <div className="storage-stack" id="system-health">
    <SettingsDetailHeader title="System health" actions={
      <Button type="button" variant="outline" size="sm" onClick={() => void loader.refresh()} disabled={loading}>
        <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
      </Button>
    } />
    {error !== null && error !== '' && <StorageNotice feedback={{ text: error, error: true }} />}
    {loading && data === null && <SystemHealthLoading />}
    {data !== null && <SystemHealthReport data={data} loading={loading} checkedAt={checkedAt} />}
  </div>
}
