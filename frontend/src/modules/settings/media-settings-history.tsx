import { useCallback, useEffect, useRef, useState } from 'react'
import { ScanFace } from 'lucide-react'
import { RequestFailureNotice } from '@/components/ui/connection-notice'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { apiFetch, formatBytes } from '@/lib/api'
import { acquirePeopleThumbnail } from '@/lib/thumbnail-cache'
import { NumberedPager } from '@/modules/files/numbered-pagination'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import {
  MEDIA_CHANGED_EVENT,
  faceThumbnailsPageSize,
  faceThumbnailsPath,
  jobStatusLabel,
  mediaHistoryPageSize,
  mediaJobStatuses,
  mediaJobsPath,
  mediaTasks,
  notifyMediaChanged,
  type FaceThumbnail,
  type FaceThumbnailsPage,
  type MediaHistoryPage,
  type MediaJobStatus,
  type MediaTask,
} from './media'
import { MediaJobRow } from './media-settings-jobs-parts'
import { mediaTaskLabel } from './media-settings-labels'
import { TimeText } from './media-settings-parts'
import { SettingsJobFilter, SettingsJobFilters, SettingsJobList, SettingsJobSection } from './settings-job-list'
import { SettingsJobRow } from './settings-job-row'

const REFRESH_INTERVAL_MS = 15_000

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
  // WHY: Switching tabs remounts nothing, so reactivation must not refetch a loaded query; explicit refreshes bump the revision and miss.
  const loadedQueries = useRef(new Map<string, number>())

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
    const signature = `${view}|${page}|${statusFilter}|${taskFilter}`
    if (loadedQueries.current.get(signature) === revision) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    void (async () => {
      try {
        if (view === 'thumbnails') {
          const jobsPage = await apiFetch<MediaHistoryPage>(
            mediaJobsPath({ page, status: statusFilter, task: taskFilter }),
            { signal: controller.signal, cache: 'no-store' },
          )
          if (controller.signal.aborted) return
          setData(jobsPage)
          if (jobsPage.page !== page) setPage(jobsPage.page)
        } else {
          const facePage = await apiFetch<FaceThumbnailsPage>(faceThumbnailsPath({ page }), { signal: controller.signal, cache: 'no-store' })
          if (controller.signal.aborted) return
          setFaces(facePage)
          if (facePage.page !== page) setPage(facePage.page)
        }
        loadedQueries.current.set(signature, revision)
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
  return <SettingsJobFilters>
    <SettingsJobFilter label="Thumbnail history view" value={history.view} disabled={busy}
      onChange={event => history.changeView(event.target.value as 'thumbnails' | 'faces')}>
      <option value="thumbnails">Thumbnails</option>
      <option value="faces">Face thumbnails</option>
    </SettingsJobFilter>
    {history.view === 'thumbnails' && <>
      <SettingsJobFilter label="Type" value={history.taskFilter} disabled={busy}
        onChange={event => history.changeTask(event.target.value as MediaTask | '')}>
        <option value="">All types</option>
        {mediaTasks.map(task => <option key={task} value={task}>{mediaTaskLabel(task)}</option>)}
      </SettingsJobFilter>
      <SettingsJobFilter label="Status" value={history.statusFilter} disabled={busy}
        onChange={event => history.changeStatus(event.target.value as MediaJobStatus | '')}>
        <option value="">All statuses</option>
        {mediaJobStatuses.map(status => <option key={status} value={status}>{jobStatusLabel(status)}</option>)}
      </SettingsJobFilter>
    </>}
  </SettingsJobFilters>
}

function ThumbnailHistoryList({ data, loading, filtered, retry }: {
  data: MediaHistoryPage | null
  loading: boolean
  filtered: boolean
  retry: HistoryRetry
}) {
  return <SettingsJobList items={data?.jobs ?? null} pending={loading} label="Thumbnail jobs" loadingLabel="Loading thumbnail history…"
    renderRow={job => <MediaJobRow key={job.id} job={job} retry={retry} />}
    empty={<CompactEmptyState illustration="jobs"
      title={filtered ? 'No thumbnail jobs match these filters' : 'No thumbnail jobs yet'}
      description={filtered ? 'Try a different type or status.' : 'Thumbnail jobs will appear here as previews are generated.'} />}
  />
}

// WHY: The crop URL mirrors the AI People endpoint without importing the optional AI feature into settings.
function faceCropPath(faceId: string) {
  return `/system/ai/people/faces/${encodeURIComponent(faceId)}/thumbnail`
}

function FaceThumbnailRow({ row }: { row: FaceThumbnail }) {
  return <SettingsJobRow faceId={row.faceId} file={row.personName ?? 'Unnamed face'} note={row.fileName}
    task="Face thumbnail" status={jobStatusLabel('completed')} tone="completed"
    thumbnail={<span className="settings-file-thumbnail" aria-hidden="true">
      <PrivateThumbnail path={faceCropPath(row.faceId)} alt="" acquire={acquirePeopleThumbnail} fallback={<ScanFace size={18} />} />
    </span>}>
    <dl className="settings-media-job-meta">
      <div><dt>Size</dt><dd>{formatBytes(row.sizeBytes)}</dd></div>
      <div><dt>Completed</dt><dd><TimeText value={row.completedAt} fallback="—" /></dd></div>
    </dl>
  </SettingsJobRow>
}

function FaceThumbnails({ faces, loading }: { faces: FaceThumbnailsPage | null; loading: boolean }) {
  return <div className="storage-stack">
    <SettingsJobList items={faces?.thumbnails ?? null} pending={loading} label="Recent face thumbnails" loadingLabel="Loading face thumbnails…"
      renderRow={row => <FaceThumbnailRow key={row.faceId} row={row} />}
      empty={<CompactEmptyState illustration="indexing" title="No face thumbnails yet"
        description="Face thumbnails will appear here as People grouping generates them." />} />
    {faces !== null && faces.total > faces.thumbnails.length && <p className="storage-meta">Showing {faces.thumbnails.length} of {faces.total.toLocaleString()} face thumbnails.</p>}
  </div>
}

export function MediaHistory({ active }: { active: boolean }) {
  const history = useMediaHistory(active)
  const { data, faces, loading, error } = history
  const retry = useHistoryRetry({ data, loading, error, refresh: history.refresh })

  function goToPage(target: number) {
    if (loading || retry.busy) return
    history.setPage(target)
    document.getElementById('media-history-title')?.focus()
  }

  const showThumbnails = history.view === 'thumbnails'
  const { visiblePage, pagerLabel, pageSize } = showThumbnails
    ? { visiblePage: data, pagerLabel: 'Thumbnail history pages', pageSize: mediaHistoryPageSize }
    : { visiblePage: faces, pagerLabel: 'Face thumbnail pages', pageSize: faceThumbnailsPageSize }
  return <SettingsJobSection id="media-history-title" title="Thumbnail history" filters={<HistoryFilters history={history} busy={retry.busy} />}>
    {active && <RequestFailureNotice title="Couldn’t refresh thumbnail history" error={error} retrying={loading}
      stale={visiblePage !== null} onRetry={history.refresh} />}
    {showThumbnails
      ? <ThumbnailHistoryList data={data} loading={loading} filtered={Boolean(history.taskFilter || history.statusFilter)} retry={retry} />
      : <FaceThumbnails faces={faces} loading={loading} />}
    <NumberedPager
      page={visiblePage?.page}
      total={visiblePage?.total ?? 0}
      pending={loading}
      disabled={retry.busy}
      label={pagerLabel}
      pageSize={pageSize}
      onNavigatePage={goToPage}
    />
    {showThumbnails && <StorageNotice feedback={retry.feedback} />}
  </SettingsJobSection>
}
