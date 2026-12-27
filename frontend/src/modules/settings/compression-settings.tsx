import { Activity, useCallback, useState } from 'react'
import { PanelContent } from './settings-panel'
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
import {
  compressionHash,
  compressionTabForHash,
  compressionTabLabel,
  compressionTabs,
} from './navigation'
import './compression-settings.css'

export { CompressionJobsAdmin } from './compression-jobs-admin'
export { CompressionWorkersAdmin } from './compression-workers-admin'

export function CompressionSettings() {
  const state = useOwnerCompression()
  const { overview, bulk, reviewJob, closeReview, reviewChanged } = state
  const { data, loading, error, reload, readBlocked } = overview
  return (
    <PanelContent><div className="storage-stack settings-compression">
      <nav className="compression-subtabs" aria-label="Compression">
        {compressionTabs.map(id => (
          <Link key={id} to={compressionHash(id)} aria-current={state.tab === id ? 'page' : undefined}
            onClick={() => { if (state.tab === id && !loading && !bulk.bulkAction) reload() }}>
            {compressionTabLabel(id)}
            {id === 'review' && data && data.reviewCount > 0 && <span>{data.reviewCount}</span>}
          </Link>
        ))}
      </nav>
      <CompressionReadError error={error} hasData={Boolean(data)} reload={reload} />
      {loading && !data && <CompressionSettingsLoading tab={state.tab} />}
      {data && <CompressionOwnerSections state={state} data={data} />}
      <CompressionBulkDialog bulk={bulk} readBlocked={readBlocked} />
      {bulk.toast}
      {reviewJob && (
        <SelectedCompressionReview
          reviewJob={reviewJob}
          closeReview={closeReview}
          reviewChanged={reviewChanged}
        />
      )}
    </div></PanelContent>
  )
}

function useOwnerCompression() {
  const tab = compressionTabForHash(useLocation().hash)
  const [list, setList] = useState<'review' | 'history' | null>(null)
  if (tab !== 'settings' && list !== tab) setList(tab)
  const [status, setStatus] = useState<CompressionStatusFilter>('')
  const [reviewJob, setReviewJob] = useState<CompressionJob | null>(null)
  const queryStatus = list === 'review' ? 'review' : status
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
    list,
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

function CompressionOwnerSections({
  state,
  data,
}: {
  state: ReturnType<typeof useOwnerCompression>
  data: CompressionOverview
}) {
  const { tab, setPolicy, status, changeStatus, bulk, overview, retry, setReviewJob } = state
  const { loading, readBlocked } = overview
  return (
    <div className="storage-stack" aria-busy={loading}>
      <CompressionPolicyPanel
        policy={data.policy}
        savedBytes={data.savedBytes}
        savedImageBytes={data.savedImageBytes}
        savedVideoBytes={data.savedVideoBytes}
        setPolicy={setPolicy}
        visible={tab === 'settings'}
        readBlocked={readBlocked}
      />
      {state.list && <Activity mode={tab === 'settings' ? 'hidden' : 'visible'}>
        <CompressionHistorySection
          data={data}
          review={state.list === 'review'}
          status={status}
          changeStatus={changeStatus}
          bulk={bulk}
          overview={overview}
          retry={retry}
          openReview={setReviewJob}
        />
      </Activity>}
    </div>
  )
}
