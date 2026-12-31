import { RequestFailureNotice } from '@/components/ui/connection-notice'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { PanelContent } from './settings-panel'
import { ArrowRight } from 'lucide-react'
import { useJobRefresh } from './compression-job-refresh'
import { useState } from 'react'
import { Link } from 'react-router'
import { formatBytes } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { CompressionJobStatusFilter } from './compression-job-presentation'
import { CompressionJobsList } from './compression-jobs-list'
import { useCompressionRetry } from './compression-jobs-retry'
import {
  CompressionPagination,
} from './compression-settings-loading'
import { SettingsJobListSkeleton } from './settings-job-list'
import {
  type CompressionStatusFilter,
  useCompressionOverview,
} from './compression-settings-overview'
import { SettingsRefresh } from './detail'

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
      <RequestFailureNotice title="Couldn’t refresh compression jobs" error={error} stale={data !== null} retrying={loading} onRetry={reload} />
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
        loading && <SettingsJobListSkeleton label="Loading compression jobs…" />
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
