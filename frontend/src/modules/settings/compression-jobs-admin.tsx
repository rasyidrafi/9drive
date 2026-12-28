import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { PanelContent, usePanelActive } from './settings-panel'
import { ArrowRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { formatBytes } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { CompressionJobStatusFilter } from './compression-job-presentation'
import { CompressionJobsList } from './compression-jobs-list'
import { useCompressionRetry } from './compression-jobs-retry'
import {
  CompressionJobsLoading,
  CompressionPagination,
  CompressionReadError,
} from './compression-settings-loading'
import {
  type CompressionStatusFilter,
  useCompressionOverview,
} from './compression-settings-overview'
import { SettingsRefresh } from './detail'

const REPORT_REFRESH_MS = 15_000
const changingStatuses = new Set(['waiting', 'queued', 'leased', 'validating'])

function useJobRefresh(overview: ReturnType<typeof useCompressionOverview>, retrying: boolean) {
  const { reload, readBlocked, paginating, data } = overview
  const active = usePanelActive() && data?.jobs.some(job => changingStatuses.has(job.status))
  useEffect(() => {
    if (!active || readBlocked || paginating || retrying) return
    const timer = window.setInterval(() => {
      if (!document.hidden) reload()
    }, REPORT_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [active, readBlocked, paginating, retrying, reload])
}

export function CompressionJobsAdmin() {
  const [status, setStatus] = useState<CompressionStatusFilter>('')
  const overview = useCompressionOverview({
    status,
    failureMessage: 'Could not load compression jobs.',
  })
  const { data, loading, error, reload, readBlocked, loadingMore } = overview
  const retry = useCompressionRetry(overview)
  useJobRefresh(overview, retry.retryingJob !== null)
  function changeStatus(next: CompressionStatusFilter) {
    if (next === status) return
    retry.setJobFeedback(null)
    setStatus(next)
  }
  return (
    <PanelContent><div className="storage-stack settings-compression">
      <SettingsRefresh
        scope="jobs-compression"
        onClick={reload}
        disabled={loading || loadingMore}
        busy={loading}
      />
      <p className="storage-meta">Your account only. Review replacements in Compression.</p>
      <CompressionJobsToolbar status={status} changeStatus={changeStatus} disabled={loading} />
      <CompressionReadError error={error} hasData={Boolean(data)} reload={reload} />
      {data ? (
        <div className="storage-stack" aria-busy={loading}>
          <p className="storage-meta" role="status">
            {formatBytes(data.savedBytes)} saved · {data.jobs.length.toLocaleString()} shown.
          </p>
          <StorageNotice feedback={retry.jobFeedback} />
          <CompressionJobsList
            jobs={data.jobs}
            loading={loading}
            error={error}
            filtered={Boolean(status)}
            actions={{ ...retry, disabled: readBlocked }}
          />
          <CompressionPagination {...overview} cursor={data.nextCursor} disabled={loading} />
        </div>
      ) : (
        loading && <CompressionJobsLoading />
      )}
      <p>
        <Link className="settings-link" to="#compression">
          Open personal Compression <ArrowRight size={15} />
        </Link>
      </p>
    </div></PanelContent>
  )
}

function CompressionJobsToolbar({
  status,
  changeStatus,
  disabled,
}: {
  status: CompressionStatusFilter
  changeStatus: (next: CompressionStatusFilter) => void
  disabled: boolean
}) {
  return (
    <SettingsSectionHeader title="Recent jobs" wrap>
      <CompressionJobStatusFilter value={status} disabled={disabled} onChange={changeStatus} />
    </SettingsSectionHeader>
  )
}
