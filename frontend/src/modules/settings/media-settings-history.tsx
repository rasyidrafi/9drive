import { useCallback, useEffect, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { apiFetch, formatBytes } from '@/lib/api'
import { NumberedPager } from '@/modules/files/numbered-pagination'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import {
  MEDIA_CHANGED_EVENT,
  jobStatusLabel,
  mediaHistoryPageSize,
  mediaJobStatuses,
  mediaJobsPath,
  mediaTasks,
  notifyMediaChanged,
  type FaceThumbnailsPage,
  type MediaHistoryPage,
  type MediaJobStatus,
  type MediaTask,
} from './media'
import { MediaJobRow, MediaJobsRetry } from './media-settings-jobs-parts'
import { mediaTaskLabel } from './media-settings-labels'
import { TimeText } from './media-settings-parts'
import { filteredHash } from './navigation'

const REFRESH_INTERVAL_MS = 15_000
const HISTORY_SKELETON_ROWS = [0, 1, 2]

function useMediaHistory(active: boolean) {
  const [view, setView] = useState<'thumbnails' | 'faces'>('thumbnails')
  const [taskFilter, setTaskFilter] = useState<MediaTask | ''>('')
  const [statusFilter, setStatusFilter] = useState<MediaJobStatus | ''>('')
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<MediaHistoryPage | null>(null)
  const [faces, setFaces] = useState<FaceThumbnailsPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const refresh = useCallback(() => setRevision(value => value + 1), [])

  function changeTask(next: MediaTask | '') {
    setTaskFilter(next)
    setPage(1)
  }
  function changeStatus(next: MediaJobStatus | '') {
    setStatusFilter(next)
    setPage(1)
  }

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setLoading(true)
    void (async () => {
      try {
        if (view === 'thumbnails') {
          const jobsPage = await apiFetch<MediaHistoryPage>(
            mediaJobsPath({ page, status: statusFilter || undefined, task: taskFilter || undefined }),
            { signal: controller.signal, cache: 'no-store' },
          )
          if (controller.signal.aborted) return
          setData(jobsPage)
          if (jobsPage.page !== page) setPage(jobsPage.page)
        } else {
          const facePage = await apiFetch<FaceThumbnailsPage>('/system/media/face-thumbnails', { signal: controller.signal, cache: 'no-store' })
          if (controller.signal.aborted) return
          setFaces(facePage)
        }
        setError('')
      } catch (reason) {
        if (!controller.signal.aborted) setError(errorMessage(reason, 'Could not load thumbnail history.'))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => controller.abort()
  }, [active, view, page, statusFilter, taskFilter, revision])

  useEffect(() => {
    if (!active) return
    const onChanged = () => refresh()
    window.addEventListener(MEDIA_CHANGED_EVENT, onChanged)
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') refresh()
    }, REFRESH_INTERVAL_MS)
    return () => {
      window.removeEventListener(MEDIA_CHANGED_EVENT, onChanged)
      window.clearInterval(timer)
    }
  }, [active, refresh])

  function changeView(next: 'thumbnails' | 'faces') {
    setError('')
    setLoading(true)
    setView(next)
  }

  return { view, changeView, taskFilter, statusFilter, page, setPage, data, faces, loading, error, refresh, changeTask, changeStatus }
}

function useHistoryRetry({ data, loading, error, refresh }: {
  data: MediaHistoryPage | null
  loading: boolean
  error: string
  refresh: () => void
}) {
  const [pending, setPending] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const failedCount = data?.counts.failed ?? 0
  const readBlocked = loading || error !== ''

  async function retryFailed(jobId?: string) {
    if (data === null || pending !== null || readBlocked || (jobId === undefined && failedCount === 0)) return
    setPending(jobId ?? 'all')
    setFeedback(null)
    try {
      await apiFetch<void>('/system/media/retry', { method: 'POST', body: JSON.stringify({ jobId }) })
      setFeedback({ text: jobId === undefined ? 'Failed thumbnail jobs queued for retry.' : 'Thumbnail regeneration queued.' })
      notifyMediaChanged()
      refresh()
    } catch {
      setFeedback({ text: 'Could not retry failed jobs. Refresh to check the current job counts.', error: true })
      refresh()
    } finally {
      setPending(null)
    }
  }
  return { busy: pending !== null, pending, feedback, failedCount, readBlocked, retryFailed }
}

type HistoryRetry = ReturnType<typeof useHistoryRetry>

function HistoryFilters({ history, busy }: { history: ReturnType<typeof useMediaHistory>; busy: boolean }) {
  return <div className="settings-media-history-filters">
    <label className="storage-field settings-media-filter">
      <span className="sr-only">Thumbnail history view</span>
      <select value={history.view} disabled={busy} onChange={event => history.changeView(event.target.value as 'thumbnails' | 'faces')}>
        <option value="thumbnails">Thumbnails</option>
        <option value="faces">Face thumbnails</option>
      </select>
    </label>
    <label className="storage-field settings-media-filter">
      <span className="sr-only">Type</span>
      <select value={history.taskFilter} disabled={busy || history.view === 'faces'} onChange={event => history.changeTask(event.target.value as MediaTask | '')}>
        <option value="">All types</option>
        {mediaTasks.map(task => <option key={task} value={task}>{mediaTaskLabel(task)}</option>)}
      </select>
    </label>
    <label className="storage-field settings-media-filter">
      <span className="sr-only">Status</span>
      <select value={history.statusFilter} disabled={busy || history.view === 'faces'} onChange={event => history.changeStatus(event.target.value as MediaJobStatus | '')}>
        <option value="">All statuses</option>
        {mediaJobStatuses.map(status => <option key={status} value={status}>{jobStatusLabel(status)}</option>)}
      </select>
    </label>
  </div>
}

function HistoryList({ data, loading, filtered, retry }: {
  data: MediaHistoryPage | null
  loading: boolean
  filtered: boolean
  retry: HistoryRetry
}) {
  if (loading && data === null) {
    return <LoadingRegion label="Loading thumbnail history…" className="storage-stack">
      {HISTORY_SKELETON_ROWS.map(row => <Bone key={row} w="100%" h={52} />)}
    </LoadingRegion>
  }
  if (data === null || data.jobs.length > 0) {
    if (data === null) return null
    return <ul aria-label="Thumbnail jobs">
      {data.jobs.map(job => <MediaJobRow key={job.id} job={job} retry={retry} />)}
    </ul>
  }
  return <CompactEmptyState
    illustration="jobs"
    title={filtered ? 'No thumbnail jobs match these filters' : 'No thumbnail jobs yet'}
    description={filtered ? 'Try a different type or status.' : 'Thumbnail jobs will appear here as previews are generated.'}
  />
}

function FaceThumbnails({ faces }: { faces: FaceThumbnailsPage | null }) {
  return <div className="storage-stack">
    <p className="storage-meta">Generated crops for detected faces, newest first.</p>
    {faces === null
      ? <LoadingRegion label="Loading face thumbnails…"><Bone w="100%" h={52} /></LoadingRegion>
      : faces.thumbnails.length === 0
        ? <CompactEmptyState illustration="jobs" title="No face thumbnails yet" description="Face thumbnails will appear here as People grouping generates them." />
        : <ul className="storage-stack" aria-label="Recent face thumbnails">
            {faces.thumbnails.map(row => <li key={row.faceId} className="storage-row">
              <div className="settings-media-heading">
                <span>{row.personName ?? 'Unnamed face'}</span>
                <span className="storage-meta block">{row.fileName}</span>
              </div>
              <span className="storage-meta">{formatBytes(row.sizeBytes)} · <TimeText value={row.completedAt} fallback="—" /></span>
            </li>)}
          </ul>}
    {faces !== null && faces.total > faces.thumbnails.length && <p className="storage-meta">Showing {faces.thumbnails.length} of {faces.total.toLocaleString()} face thumbnails.</p>}
  </div>
}

function HistoryLoadError({ error, loading, stale, onRetry }: {
  error: string; loading: boolean; stale: boolean; onRetry: () => void
}) {
  if (error === '') return null
  return <div className="storage-row">
    <StorageNotice feedback={{ text: stale ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
    <Button type="button" variant="outline" size="sm" loading={loading} onClick={onRetry}>Retry</Button>
  </div>
}

export function MediaHistory({ active }: { active: boolean }) {
  const history = useMediaHistory(active)
  const { data, faces, loading, error, page } = history
  const retry = useHistoryRetry({ data, loading, error, refresh: history.refresh })

  function goToPage(target: number) {
    if (loading || retry.busy) return
    history.setPage(target)
    document.getElementById('media-history-title')?.focus()
  }

  return <section className="storage-stack" aria-labelledby="media-history-title">
    <SettingsSectionHeader id="media-history-title" tabIndex={-1} title="Thumbnail history" wrap>
      <HistoryFilters history={history} busy={retry.busy} />
    </SettingsSectionHeader>
    <HistoryLoadError error={error} loading={loading}
      stale={Boolean(history.view === 'thumbnails' ? data : faces)} onRetry={history.refresh} />
    {history.view === 'thumbnails' ? <>
    <HistoryList data={data} loading={loading} filtered={Boolean(history.taskFilter || history.statusFilter)} retry={retry} />
    <NumberedPager
      page={page}
      total={data?.total ?? 0}
      pending={loading}
      disabled={retry.busy}
      label="Thumbnail history pages"
      pageSize={mediaHistoryPageSize}
      onNavigatePage={goToPage}
    />
    <MediaJobsRetry title="Retry failed jobs" failedCount={retry.failedCount} busy={retry.pending === 'all'} disabled={retry.readBlocked || retry.busy} onRetry={() => void retry.retryFailed()} />
    <StorageNotice feedback={retry.feedback} />
    </> : (faces !== null || loading) && <FaceThumbnails faces={faces} />}
    <p><Link className="settings-link" to={filteredHash('workers', 'thumbnails')}>Manage workers <ArrowRight size={15} /></Link></p>
  </section>
}
