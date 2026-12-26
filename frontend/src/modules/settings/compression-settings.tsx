import { ArrowRight } from 'lucide-react'
import { useCallback, useState } from 'react'
import { Link, useLocation } from 'react-router'
import type { CompressionJob, CompressionOverview, CompressionPolicy } from './compression'
import { useCompressionBulk } from './compression-history-bulk'
import { CompressionBulkDialog, SelectedCompressionReview } from './compression-history-dialogs'
import { CompressionHistorySection } from './compression-history-section'
import { useCompressionRetry } from './compression-jobs-retry'
import { CompressionPolicyPanel } from './compression-policy-panel'
import { CompressionReadError, CompressionSettingsLoading } from './compression-settings-loading'
import {
  type CompressionStatusFilter,
  useCompressionOverview,
} from './compression-settings-overview'
import { SettingsDetailHeader, SettingsRefresh, SettingsTabs } from './detail'
import {
  type CompressionTab,
  compressionHash,
  compressionTabForHash,
  compressionTabLabel,
  compressionTabs,
  filteredHash,
} from './navigation'
import './compression-settings.css'

export { CompressionJobsAdmin } from './compression-jobs-admin'
export { CompressionWorkersAdmin } from './compression-workers-admin'

export function CompressionSettings({ isAdmin = false }: { isAdmin?: boolean }) {
  const state = useOwnerCompression()
  const { overview, bulk, reviewJob, closeReview, reviewChanged } = state
  const { data, loading, error, reload, readBlocked } = overview
  return (
    <div className="storage-stack settings-compression">
      <CompressionSettingsHeader
        tab={state.tab}
        overview={overview}
        bulkBusy={Boolean(bulk.bulkAction)}
      />
      <CompressionReadError error={error} hasData={Boolean(data)} reload={reload} />
      {loading && !data && <CompressionSettingsLoading />}
      {data && <CompressionOwnerSections state={state} data={data} isAdmin={isAdmin} />}
      <CompressionBulkDialog bulk={bulk} readBlocked={readBlocked} />
      {bulk.toast}
      {reviewJob && (
        <SelectedCompressionReview
          reviewJob={reviewJob}
          closeReview={closeReview}
          reviewChanged={reviewChanged}
        />
      )}
    </div>
  )
}

function useOwnerCompression() {
  const tab = compressionTabForHash(useLocation().hash)
  const [status, setStatus] = useState<CompressionStatusFilter>('')
  const [reviewJob, setReviewJob] = useState<CompressionJob | null>(null)
  const queryStatus = tab === 'review' ? 'review' : status
  const overview = useCompressionOverview({
    status: queryStatus,
    failureMessage: 'Could not load compression settings.',
  })
  const { data, reload, setData, revision } = overview
  const retry = useCompressionRetry(overview)
  const bulk = useCompressionBulk({
    jobs: data?.jobs ?? [],
    reload,
    scope: `${queryStatus}:${revision}`,
    setJobFeedback: retry.setJobFeedback,
  })
  function changeStatus(next: CompressionStatusFilter) {
    if (next === status || bulk.bulkAction) return
    retry.setJobFeedback(null)
    setStatus(next)
  }
  function setPolicy(policy: CompressionPolicy) {
    setData((previous) => (previous ? { ...previous, policy } : previous))
  }
  const closeReview = useCallback(() => setReviewJob(null), [])
  function reviewChanged() {
    closeReview()
    bulk.notify('Compression review saved')
    reload()
  }
  return {
    tab,
    overview,
    bulk,
    status,
    changeStatus,
    setPolicy,
    retry,
    setReviewJob,
    reviewJob,
    closeReview,
    reviewChanged,
  }
}

function CompressionSettingsHeader({
  tab,
  overview,
  bulkBusy,
}: {
  tab: CompressionTab
  overview: ReturnType<typeof useCompressionOverview>
  bulkBusy: boolean
}) {
  const { reload, loading, loadingMore } = overview
  return (
    <>
      <SettingsDetailHeader
        id="settings-compression-title"
        title="Compression"
        description="Save space on your uploads."
        actions={
          <SettingsRefresh
            scope="compression"
            onClick={reload}
            disabled={loading || loadingMore || bulkBusy}
            busy={loading}
          />
        }
      />
      <SettingsTabs
        label="Compression"
        value={tab}
        items={compressionTabs.map((id) => ({ id, label: compressionTabLabel(id) }))}
        href={compressionHash}
      />
    </>
  )
}

function CompressionOwnerSections({
  state,
  data,
  isAdmin,
}: {
  state: ReturnType<typeof useOwnerCompression>
  data: CompressionOverview
  isAdmin: boolean
}) {
  const { tab, setPolicy, status, changeStatus, bulk, overview, retry, setReviewJob } = state
  const { loading, readBlocked } = overview
  return (
    <div className="storage-stack" aria-busy={loading}>
      <CompressionPolicyPanel
        policy={data.policy}
        setPolicy={setPolicy}
        visible={tab === 'settings'}
        readBlocked={readBlocked}
      />
      {tab !== 'settings' && (
        <CompressionHistorySection
          data={data}
          review={tab === 'review'}
          status={status}
          changeStatus={changeStatus}
          bulk={bulk}
          overview={overview}
          retry={retry}
          openReview={setReviewJob}
        />
      )}
      {isAdmin && <CompressionAdminLinks />}
    </div>
  )
}

function CompressionAdminLinks() {
  return (
    <div className="flex gap-5 flex-wrap">
      <Link className="settings-link" to={filteredHash('workers', 'compression')}>
        Manage workers <ArrowRight size={15} />
      </Link>
      <Link className="settings-link" to={filteredHash('jobs', 'compression')}>
        View jobs <ArrowRight size={15} />
      </Link>
    </div>
  )
}
