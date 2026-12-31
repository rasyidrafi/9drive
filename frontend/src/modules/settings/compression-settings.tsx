import { RequestFailureNotice } from '@/components/ui/connection-notice'
import { useJobRefresh } from './compression-job-refresh'
import { Activity, useCallback, useState } from 'react'
import { SettingsRefresh, SettingsSubtabs } from './detail'
import { PanelContent } from './settings-panel'
import { useLocation } from 'react-router'
import type { CompressionJob, CompressionOverview, CompressionPolicy } from './compression'
import { useCompressionBulk } from './compression-history-bulk'
import { CompressionBulkDialog, SelectedCompressionReview } from './compression-history-dialogs'
import { CompressionHistorySection } from './compression-history-section'
import { useCompressionRetry } from './compression-jobs-retry'
import { CompressionPolicyPanel } from './compression-policy-panel'
import { CompressionSettingsLoading } from './compression-settings-loading'
import {
  type CompressionStatusFilter,
  type CompressionTaskFilter,
  useCompressionOverview,
} from './compression-settings-overview'
import {
  compressionHash,
  compressionTabForHash,
  compressionTabLabel,
  compressionTabs,
  type CompressionTab,
} from './navigation'
import './compression-settings.css'

export { CompressionJobsAdmin } from './compression-jobs-admin'
export { CompressionWorkersAdmin } from './compression-workers-admin'

function useHistoryRefresh(state: ReturnType<typeof useOwnerCompression>, disabled: boolean) {
  useJobRefresh(state.overview, state.tab !== 'history' || disabled || state.bulk.selection.size > 0)
}

export function CompressionSettings() {
  const state = useOwnerCompression()
  const { overview, bulk, reviewJob, closeReview, reviewChanged, refresh } = state
  const { data, loading, error, loadingMore, readBlocked } = overview
  const refreshDisabled = loading || loadingMore || Boolean(bulk.bulkAction) || state.retry.retryingJob !== null || reviewJob !== null
  useHistoryRefresh(state, refreshDisabled)
  return (
    <PanelContent><div className="storage-stack settings-compression">
      <SettingsRefresh scope="processing-compression" disabled={refreshDisabled} busy={loading} onClick={refresh} />
      <SettingsSubtabs label="Compression" value={state.tab} href={compressionHash}
        onReselect={refreshDisabled ? undefined : refresh} items={compressionTabs.map(id => ({
          id, label: compressionTabLabel(id), count: id === 'review' ? data?.reviewCount : undefined,
        }))} />
      <RequestFailureNotice title="Couldn’t refresh compression" error={error} stale={data !== null} retrying={loading} onRetry={refresh} />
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

function useCompressionListPage(tab: CompressionTab) {
  const [list, setList] = useState<Exclude<CompressionTab, 'settings'> | null>(null)
  const [listPage, setListPage] = useState(1)
  if (tab !== 'settings' && list !== tab) {
    setList(tab)
    setListPage(1)
  }
  return { list, listPage, setListPage, clearList: () => setList(null) }
}

function useOwnerCompression() {
  const tab = compressionTabForHash(useLocation().hash)
  const { list, listPage, setListPage, clearList } = useCompressionListPage(tab)
  const [status, setStatus] = useState<CompressionStatusFilter>('')
  const [task, setTask] = useState<CompressionTaskFilter>('')
  const [reviewJob, setReviewJob] = useState<CompressionJob | null>(null)
  const queryStatus = list === 'review' ? 'review' : list === 'history' ? status : ''
  const queryTask = list === 'history' ? task : ''
  const overview = useCompressionOverview({
    status: queryStatus,
    task: queryTask,
    page: list ? listPage : undefined,
    failureMessage: 'Could not load compression settings.',
  })
  const { data, reload, setData, revision } = overview
  const retry = useCompressionRetry(overview)
  const bulk = useCompressionBulk({
    jobs: data?.jobs ?? [],
    reload,
    scope: `${queryStatus}:${queryTask}:${revision}`,
    setJobFeedback: retry.setJobFeedback,
  })
  function refresh() {
    if (tab === 'settings') clearList()
    reload()
  }
  function changeStatus(next: CompressionStatusFilter) {
    if (next === status || bulk.bulkAction) return
    retry.setJobFeedback(null)
    setStatus(next)
    setListPage(1)
  }
  function changeTask(next: CompressionTaskFilter) {
    if (next === task || bulk.bulkAction) return
    retry.setJobFeedback(null)
    setTask(next)
    setListPage(1)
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
    listPage,
    setListPage,
    overview,
    bulk,
    status,
    changeStatus,
    task,
    changeTask,
    setPolicy,
    retry,
    setReviewJob,
    reviewJob,
    closeReview,
    reviewChanged,
    refresh,
  }
}

function CompressionOwnerSections({
  state,
  data,
}: {
  state: ReturnType<typeof useOwnerCompression>
  data: CompressionOverview
}) {
  const { tab, setPolicy, status, changeStatus, task, changeTask, bulk, overview, retry, setReviewJob } = state
  const { loading, readBlocked } = overview
  return (
    <div className="storage-stack" aria-busy={loading}>
      <CompressionPolicyPanel
        workers={data.workers}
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
          page={state.listPage}
          onPageChange={state.setListPage}
          status={status}
          changeStatus={changeStatus}
          task={task}
          changeTask={changeTask}
          bulk={bulk}
          overview={overview}
          retry={retry}
          openReview={setReviewJob}
        />
      </Activity>}
    </div>
  )
}
