import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, ArrowRight, Check, Copy, Plus, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { apiFetch, formatBytes } from '@/lib/api'
import { StorageNotice, errorMessage, type Feedback } from '@/pages/storage-settings-ui'
import { Link } from 'react-router-dom'
import { filteredHash } from '@/pages/settings-navigation'
import { CompressionReview } from './compression-review'
import './compression.css'

export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = (typeof compressionTasks)[number]

export const compressionTaskLabels: Record<CompressionTask, string> = {
  'image.compress': 'Image compression',
  'video.compress': 'Video compression',
}

export function compressionTaskLabel(task: string): string {
  return compressionTaskLabels[task as CompressionTask] ?? task
}

export function formatCompressionTasks(tasks: readonly string[]): string {
  return tasks.length ? tasks.map(compressionTaskLabel).join(', ') : 'No compression tasks'
}

export const compressionStatuses = [
  'queued',
  'waiting',
  'leased',
  'validating',
  'review',
  'completed',
  'skipped',
  'discarded',
  'expired',
  'failed',
] as const
export type CompressionJobStatus = (typeof compressionStatuses)[number]

export const compressionStatusLabels: Record<CompressionJobStatus, string> = {
  queued: 'Queued',
  waiting: 'Waiting for worker',
  leased: 'In progress',
  validating: 'Verifying output',
  review: 'Review',
  completed: 'Completed',
  skipped: 'Skipped',
  discarded: 'Discarded',
  expired: 'Expired',
  failed: 'Failed',
}

export function compressionStatusLabel(status: string): string {
  return compressionStatusLabels[status as CompressionJobStatus] ?? status
}

export type CompressionMode = 'review' | 'replace'

export type CompressionPolicy = {
  automatic: boolean
  imageMiB: number
  videoMiB: number
  mode: CompressionMode
}

export type CompressionPolicyDraft = {
  automatic: boolean
  imageMiB: string
  videoMiB: string
  mode: CompressionMode
}

export function policyDraft(policy: CompressionPolicy): CompressionPolicyDraft {
  return {
    automatic: policy.automatic,
    imageMiB: String(policy.imageMiB),
    videoMiB: String(policy.videoMiB),
    mode: policy.mode,
  }
}

function parseThreshold(value: string, label: string): number | string {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return `${label} threshold must be a positive whole number of MiB.`
  const threshold = Number(trimmed)
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 2147483647) {
    return `${label} threshold must be between 1 and 2,147,483,647 MiB.`
  }
  return threshold
}

export function validatePolicyDraft(draft: CompressionPolicyDraft): CompressionPolicy | string {
  if (draft.mode !== 'review' && draft.mode !== 'replace') return 'Choose a valid compression mode.'
  const imageMiB = parseThreshold(draft.imageMiB, 'Image')
  if (typeof imageMiB === 'string') return imageMiB
  const videoMiB = parseThreshold(draft.videoMiB, 'Video')
  if (typeof videoMiB === 'string') return videoMiB
  return { automatic: draft.automatic, imageMiB, videoMiB, mode: draft.mode }
}

function sameThreshold(value: string, saved: number) {
  const trimmed = value.trim()
  return /^\d+$/.test(trimmed) && Number(trimmed) === saved
}

export function isPolicyDirty(draft: CompressionPolicyDraft, saved: CompressionPolicy): boolean {
  return draft.automatic !== saved.automatic ||
    draft.mode !== saved.mode ||
    !sameThreshold(draft.imageMiB, saved.imageMiB) ||
    !sameThreshold(draft.videoMiB, saved.videoMiB)
}

export type CompressionWorker = {
  id: string
  name: string
  tasks: string[]
  online: boolean
  paused: boolean
}

export const BUILTIN_COMPRESSION_WORKER_ID = 'builtin'

export type CompressionWorkerAction = 'pause' | 'resume' | 'revoke'

export const compressionWorkerActionLabels: Record<CompressionWorkerAction, string> = {
  pause: 'Pause',
  resume: 'Resume',
  revoke: 'Revoke',
}

export function compressionWorkerActions(worker: Pick<CompressionWorker, 'id' | 'paused'>): CompressionWorkerAction[] {
  if (worker.id === BUILTIN_COMPRESSION_WORKER_ID) return []
  return worker.paused ? ['resume', 'revoke'] : ['pause', 'revoke']
}

export type CompressionWorkerDraft = {
  name: string
  tasks: CompressionTask[]
}

export function validateCompressionWorkerDraft(draft: CompressionWorkerDraft): { name: string; tasks: CompressionTask[] } | string {
  const name = draft.name.trim()
  if (!name || name.length > 80) return 'Enter a worker name between 1 and 80 characters.'
  const tasks = compressionTasks.filter((task) => draft.tasks.includes(task))
  if (!tasks.length) return 'Choose at least one compression task.'
  return { name, tasks }
}

export function compressionWorkersForTask(workers: CompressionWorker[], task: CompressionTask): CompressionWorker[] {
  return workers.filter((worker) => worker.online && !worker.paused && worker.tasks.includes(task))
}

export function compressionAvailabilityLabel(workers: CompressionWorker[], task: CompressionTask): string {
  const online = compressionWorkersForTask(workers, task)
  if (!online.length) return 'Waiting for worker'
  const builtin = online.some((worker) => worker.id === BUILTIN_COMPRESSION_WORKER_ID)
  if (builtin && online.length === 1) return 'Built-in online'
  if (builtin) return `Built-in + ${online.length - 1} external online`
  return `${online.length} external online`
}

export type CompressionJob = {
  id: string
  fileId: string
  name: string
  task: string
  status: string
  mimeType: string
  outputMime: string | null
  originalBytes: string
  outputBytes: string | null
  expiresAt: string | null
  errorCode: string | null
  createdAt: string
}

export type CompressionOverview = {
  policy: CompressionPolicy
  workers: CompressionWorker[]
  jobs: CompressionJob[]
  nextCursor: string | null
  savedBytes: string
}

export function compressionListPath(options: { cursor?: string | null; status?: string | null } = {}): string {
  const params = new URLSearchParams()
  if (options.cursor) params.set('cursor', options.cursor)
  if (options.status) params.set('status', options.status)
  const query = params.toString()
  return query ? `/compression?${query}` : '/compression'
}

export function mergeCompressionJobs(existing: CompressionJob[], incoming: CompressionJob[]): CompressionJob[] {
  const seen = new Set(existing.map((job) => job.id))
  const merged = [...existing]
  for (const job of incoming) {
    if (seen.has(job.id)) continue
    seen.add(job.id)
    merged.push(job)
  }
  return merged
}

function parseByteString(value: string | null): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  try {
    const bytes = BigInt(value.trim())
    return bytes >= 0n ? bytes : null
  } catch {
    return null
  }
}

export function compressionSavings(originalBytes: string, outputBytes: string | null): { bytes: bigint; percent: string } | null {
  if (outputBytes === null) return null
  const original = parseByteString(originalBytes)
  const output = parseByteString(outputBytes)
  if (original === null || output === null || original <= 0n) return null
  const bytes = original - output
  const percent = `${Number((bytes * 1000n) / original) / 10}%`
  return { bytes, percent }
}

const compressionDateFormatter = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

export function formatCompressionDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? compressionDateFormatter.format(date) : '—'
}

function TimeText({ value, fallback }: { value: string | null | undefined; fallback: string }) {
  if (!value || !Number.isFinite(Date.parse(value))) return <>{fallback}</>
  return <time dateTime={value}>{formatCompressionDate(value)}</time>
}

const blankWorkerDraft = (): CompressionWorkerDraft => ({ name: '', tasks: [] })

/** Owner compression policy, worker administration and paginated jobs/review queue. */
export function CompressionSettings({ isAdmin = false }: { isAdmin?: boolean }) {
  const [data, setData] = useState<CompressionOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [moreError, setMoreError] = useState('')
  const [statusFilter, setStatusFilter] = useState<CompressionJobStatus | ''>('')
  const [reloadKey, setReloadKey] = useState(0)

  const [draft, setDraft] = useState<CompressionPolicyDraft | null>(null)
  const [policyFeedback, setPolicyFeedback] = useState<Feedback | null>(null)
  const [savingPolicy, setSavingPolicy] = useState(false)

  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [bulkAction, setBulkAction] = useState<'replace' | 'discard' | null>(null)
  const [bulkConfirm, setBulkConfirm] = useState(false)
  const [jobFeedback, setJobFeedback] = useState<Feedback | null>(null)
  const [retryingJob, setRetryingJob] = useState<string | null>(null)
  const [reviewJob, setReviewJob] = useState<CompressionJob | null>(null)

  const requestRef = useRef<AbortController | null>(null)
  const moreRequestRef = useRef<AbortController | null>(null)
  const sequenceRef = useRef(0)
  const selectAllRef = useRef<HTMLInputElement>(null)

  const reload = useCallback(() => {
    setLoading(true)
    setError('')
    setMoreError('')
    setReloadKey((value) => value + 1)
  }, [])

  const loadFirst = useCallback(async (nextStatus: CompressionJobStatus | '') => {
    requestRef.current?.abort()
    moreRequestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const attempt = ++sequenceRef.current
    setLoading(true)
    setLoadingMore(false)
    setError('')
    setMoreError('')
    setSelection(new Set())
    setBulkConfirm(false)
    try {
      const result = await apiFetch<CompressionOverview>(compressionListPath({ status: nextStatus }), {
        signal: controller.signal,
        cache: 'no-store',
      })
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setData(result)
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setError(errorMessage(reason, 'Could not load compression settings.'))
    } finally {
      if (!controller.signal.aborted && attempt === sequenceRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadFirst(statusFilter)
    return () => { requestRef.current?.abort() }
  }, [statusFilter, reloadKey, loadFirst])

  useEffect(() => () => {
    requestRef.current?.abort()
    moreRequestRef.current?.abort()
  }, [])

  useEffect(() => {
    if (!data) return
    const saved = policyDraft(data.policy)
    setDraft((previous) => previous === null || !isPolicyDirty(previous, data.policy) ? saved : previous)
  }, [data?.policy.automatic, data?.policy.imageMiB, data?.policy.videoMiB, data?.policy.mode])

  const readBlocked = loading || Boolean(error)
  const policyChanged = Boolean(data && draft && isPolicyDirty(draft, data.policy))
  const visibleReviewIds = data ? data.jobs.filter((job) => job.status === 'review').map((job) => job.id) : []
  const selectedReviewCount = visibleReviewIds.filter((id) => selection.has(id)).length
  const allReviewSelected = visibleReviewIds.length > 0 && selectedReviewCount === visibleReviewIds.length

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedReviewCount > 0 && !allReviewSelected
  }, [selectedReviewCount, allReviewSelected])

  async function loadMore() {
    if (!data?.nextCursor || loading || loadingMore || bulkAction) return
    const cursor = data.nextCursor
    moreRequestRef.current?.abort()
    const controller = new AbortController()
    moreRequestRef.current = controller
    const attempt = sequenceRef.current
    setMoreError('')
    setLoadingMore(true)
    try {
      const result = await apiFetch<CompressionOverview>(compressionListPath({ cursor, status: statusFilter }), {
        signal: controller.signal,
        cache: 'no-store',
      })
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setData((previous) => previous ? {
        ...previous,
        policy: result.policy,
        workers: result.workers,
        savedBytes: result.savedBytes,
        jobs: mergeCompressionJobs(previous.jobs, result.jobs),
        nextCursor: result.nextCursor,
      } : result)
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setMoreError(errorMessage(reason, 'Could not load more compression jobs.'))
    } finally {
      if (!controller.signal.aborted && attempt === sequenceRef.current) setLoadingMore(false)
    }
  }

  function changeStatusFilter(next: CompressionJobStatus | '') {
    if (next === statusFilter || bulkAction) return
    setJobFeedback(null)
    setSelection(new Set())
    setLoading(true)
    setData((previous) => previous ? { ...previous, jobs: [], nextCursor: null } : previous)
    setStatusFilter(next)
  }

  async function savePolicy(event: FormEvent) {
    event.preventDefault()
    if (!data || !draft || savingPolicy || readBlocked) return
    const result = validatePolicyDraft(draft)
    if (typeof result === 'string') {
      setPolicyFeedback({ text: result, error: true })
      return
    }
    setSavingPolicy(true)
    setPolicyFeedback(null)
    try {
      await apiFetch<unknown>('/compression/policy', { method: 'PATCH', body: JSON.stringify(result) })
      setData((previous) => previous ? { ...previous, policy: result } : previous)
      setDraft(policyDraft(result))
      setPolicyFeedback({ text: 'Compression policy saved.' })
    } catch (reason) {
      setPolicyFeedback({ text: errorMessage(reason, 'Could not save compression policy. Refresh to check the current settings.'), error: true })
    } finally {
      setSavingPolicy(false)
    }
  }

  function resetPolicy() {
    if (!data || savingPolicy) return
    setDraft(policyDraft(data.policy))
    setPolicyFeedback(null)
  }

  function toggleReviewJob(id: string, checked: boolean) {
    setJobFeedback(null)
    setSelection((previous) => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleAllReview() {
    setJobFeedback(null)
    setSelection(allReviewSelected ? new Set() : new Set(visibleReviewIds))
  }

  async function runBulk(action: 'replace' | 'discard') {
    if (!data || bulkAction) return
    const ids = data.jobs.filter((job) => job.status === 'review' && selection.has(job.id)).map((job) => job.id)
    if (!ids.length) {
      setBulkConfirm(false)
      return
    }
    setBulkAction(action)
    setJobFeedback(null)
    let succeeded = 0
    let failed = 0
    for (const id of ids) {
      try {
        await apiFetch(`/compression/jobs/${encodeURIComponent(id)}/${action}`, {
          method: 'POST',
          body: JSON.stringify({}),
        })
        succeeded++
      } catch {
        failed++
      }
    }
    setBulkAction(null)
    setBulkConfirm(false)
    setSelection(new Set())
    const noun = succeeded === 1 ? 'job' : 'jobs'
    if (action === 'replace') {
      setJobFeedback(failed
        ? { text: succeeded ? `Replaced ${succeeded} ${noun}; ${failed} could not be replaced. Refresh to check the latest status.` : 'Could not replace the selected jobs. Refresh to check the latest status.', error: true }
        : { text: `Replaced ${succeeded} ${noun}. Originals were permanently deleted.` })
    } else {
      setJobFeedback(failed
        ? { text: succeeded ? `Kept the original for ${succeeded} ${noun}; ${failed} could not be discarded. Refresh to check the latest status.` : 'Could not keep the originals for the selected jobs. Refresh to check the latest status.', error: true }
        : { text: `Kept the original for ${succeeded} ${noun}. Compressed outputs discarded.` })
    }
    reload()
  }

  async function retryJob(job: CompressionJob) {
    if (retryingJob || bulkAction || readBlocked) return
    setRetryingJob(job.id)
    setJobFeedback(null)
    try {
      await apiFetch(`/compression/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST', body: JSON.stringify({}) })
      setJobFeedback({ text: `Retry queued for ${job.name || 'Untitled file'}.` })
      reload()
    } catch (reason) {
      setJobFeedback({ text: errorMessage(reason, `Could not retry ${job.name || 'this job'}.`), error: true })
    } finally {
      setRetryingJob(null)
    }
  }

  const closeReview = useCallback(() => setReviewJob(null), [])
  const reviewChanged = useCallback(() => {
    setReviewJob(null)
    reload()
  }, [reload])

  return <div className="storage-stack settings-compression">
    <div className="storage-row">
      <div className="settings-compression-heading">
        <h3 id="settings-compression-title">Compression</h3>
        <p className="storage-meta">Your compression policy, savings and review queue. Replacing an original keeps the file ID, folders, shares and favorites.{data ? ` ${formatBytes(data.savedBytes)} saved so far.` : ''}</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={reload} disabled={loading || loadingMore || Boolean(bulkAction)} aria-busy={loading}>
        <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
      </Button>
    </div>

    {error && <div className="storage-row">
      <StorageNotice feedback={{ text: data ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={reload} disabled={loading}>{loading ? 'Retrying…' : 'Retry'}</Button>
    </div>}

    {loading && !data && <LoadingRegion label="Loading compression settings…" className="storage-stack">
      <div className="settings-compression-facts">
        {Array.from({ length: 3 }, (_, index) => <Lines key={index} />)}
      </div>
      <div className="storage-stack">
        <Bone w={172} h={21} />
        <Lines width="78%" />
        <Bone w={132} h={36} />
      </div>
    </LoadingRegion>}

    {data && <div className="storage-stack" aria-busy={loading}>
      <form className="settings-compression-section storage-stack" onSubmit={savePolicy} aria-labelledby="compression-policy-title">
        <div className="settings-compression-heading">
          <h4 id="compression-policy-title" className="font-semibold">Automatic compression</h4>
          <p className="storage-meta">New uploads strictly larger than the threshold are processed automatically. Existing files and provider sync remain manual.</p>
        </div>
        {draft && <fieldset className="storage-stack" disabled={savingPolicy || readBlocked}>
          <label className="storage-check items-start">
            <input type="checkbox" checked={draft.automatic}
              onChange={(event) => { setPolicyFeedback(null); setDraft({ ...draft, automatic: event.target.checked }) }} />
            <span>
              <strong className="block font-semibold">Automatically compress new uploads</strong>
              <span className="storage-meta block">Only files strictly larger than the configured threshold are queued. Off by default.</span>
            </span>
          </label>
          <div className="storage-columns">
            <label className="storage-field">Image threshold (MiB)
              <Input inputMode="numeric" pattern="[0-9]+" value={draft.imageMiB}
                onChange={(event) => { setPolicyFeedback(null); setDraft({ ...draft, imageMiB: event.target.value }) }} />
              <span className="storage-meta">Default 5 MiB. Applies to image compression.</span>
            </label>
            <label className="storage-field">Video threshold (MiB)
              <Input inputMode="numeric" pattern="[0-9]+" value={draft.videoMiB}
                onChange={(event) => { setPolicyFeedback(null); setDraft({ ...draft, videoMiB: event.target.value }) }} />
              <span className="storage-meta">Default 100 MiB. Applies to video compression.</span>
            </label>
          </div>
          <label className="storage-field">Compression mode
            <select value={draft.mode}
              onChange={(event) => { setPolicyFeedback(null); setDraft({ ...draft, mode: event.target.value as CompressionMode }) }}>
              <option value="review">Review before replacing</option>
              <option value="replace">Replace automatically</option>
            </select>
            <span className="storage-meta">{draft.mode === 'review'
              ? 'Staged outputs wait for your review for seven days. Originals are deleted only when you approve a replacement.'
              : 'Verified outputs replace originals automatically.'}</span>
          </label>
          {draft.mode === 'replace' && <div className="settings-compression-warning" role="note">
            <AlertTriangle size={17} aria-hidden="true" />
            <p>Automatic replacement permanently deletes originals after verification. This cannot be undone.</p>
          </div>}
          <p className="storage-meta">Policy changes apply to future jobs only. Existing jobs keep the mode captured when they were queued, and changing this setting never approves a job waiting for review.</p>
        </fieldset>}
        <StorageNotice feedback={policyFeedback} />
        {policyChanged && <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={savingPolicy || readBlocked} onClick={resetPolicy}>Reset changes</Button>
          <Button type="submit" disabled={savingPolicy || readBlocked}>{savingPolicy ? 'Saving…' : 'Save policy'}</Button>
        </div>}
      </form>

      <section className="settings-compression-section storage-stack" aria-labelledby="compression-jobs-title">
        <div className="storage-row">
          <div className="settings-compression-heading">
            <h4 id="compression-jobs-title" className="font-semibold">History</h4>
            <p className="storage-meta">Your compression jobs and staged outputs. Review jobs wait seven days before their output is discarded automatically.</p>
          </div>
        </div>
        <p className="storage-meta" role="status">{formatBytes(data.savedBytes)} saved · {data.jobs.length.toLocaleString()} shown · {visibleReviewIds.length.toLocaleString()} waiting for review on this page.</p>
        <div className="settings-compression-toolbar">
          <label className="storage-field settings-compression-filter">Status
            <select value={statusFilter} disabled={Boolean(bulkAction)} onChange={(event) => changeStatusFilter(event.target.value as CompressionJobStatus | '')}>
              <option value="">All statuses</option>
              {compressionStatuses.map((status) => <option key={status} value={status}>{compressionStatusLabels[status]}</option>)}
            </select>
          </label>
        </div>
        <p className="storage-meta">Logical savings counts bytes saved by completed replacements and is separate from provider quota and background cleanup.</p>
        <StorageNotice feedback={jobFeedback} />
        {data.jobs.some((job) => job.status === 'review') && <div className="settings-compression-bulk" role="group" aria-label="Bulk review actions">
          <label className="storage-check">
            <input ref={selectAllRef} type="checkbox" checked={allReviewSelected} onChange={toggleAllReview} disabled={Boolean(bulkAction)} />
            Select all review jobs
          </label>
          <span className="storage-meta">{selection.size} selected</span>
          <div className="storage-actions">
            <Button type="button" size="sm" variant="outline" disabled={!selection.size || Boolean(bulkAction) || readBlocked} onClick={() => void runBulk('discard')}>
              {bulkAction === 'discard' ? 'Keeping originals…' : 'Keep original selected'}
            </Button>
            <Button type="button" size="sm" disabled={!selection.size || Boolean(bulkAction) || readBlocked} onClick={() => { setJobFeedback(null); setBulkConfirm(true) }}>
              {bulkAction === 'replace' ? 'Replacing…' : 'Replace selected'}
            </Button>
          </div>
        </div>}
        {loading && data.jobs.length === 0
          ? <LoadingRegion label="Loading compression jobs…" className="storage-stack">
            <Lines width="72%" /><Lines width="58%" /><Lines width="64%" />
          </LoadingRegion>
          : data.jobs.length === 0
            ? <CompactEmptyState illustration="jobs"
              title={statusFilter ? `No ${compressionStatusLabel(statusFilter).toLowerCase()} jobs` : 'No compression jobs yet'}
              description={statusFilter ? 'Try another status or refresh.' : 'Compression jobs appear here after automatic processing or manual requests from Files.'} />
            : <ul className="settings-compression-jobs" aria-label="Compression jobs">
              {data.jobs.map((job) => {
                const review = job.status === 'review'
                const savings = compressionSavings(job.originalBytes, job.outputBytes)
                const savingsText = !savings ? '—' : savings.bytes > 0n ? `${formatBytes(savings.bytes)} (${savings.percent})` : `No savings (${savings.percent})`
                const label = job.name || 'Untitled file'
                return <li key={job.id} className="settings-compression-job" data-status={job.status} data-file-id={job.fileId}>
                  <div className="settings-compression-job-head">
                    {review && <input type="checkbox" aria-label={`Select ${label}`} checked={selection.has(job.id)} disabled={Boolean(bulkAction)} onChange={(event) => toggleReviewJob(job.id, event.target.checked)} />}
                    <span className="settings-compression-job-file">{label}</span>
                    <span className="settings-compression-badge">{compressionTaskLabel(job.task)}</span>
                    <span className="settings-compression-badge" data-status={job.status}>{compressionStatusLabel(job.status)}</span>
                  </div>
                  <dl className="settings-compression-job-meta">
                    <div><dt>Format</dt><dd>{job.mimeType}{job.outputMime ? ` → ${job.outputMime}` : ''}</dd></div>
                    <div><dt>Original</dt><dd>{formatBytes(job.originalBytes)}</dd></div>
                    <div><dt>Output</dt><dd>{job.outputBytes ? formatBytes(job.outputBytes) : '—'}</dd></div>
                    <div><dt>Savings</dt><dd>{savingsText}</dd></div>
                    <div><dt>Created</dt><dd><TimeText value={job.createdAt} fallback="—" /></dd></div>
                    <div><dt>Expires</dt><dd><TimeText value={job.expiresAt} fallback="—" /></dd></div>
                  </dl>
                  {job.errorCode && <p className="settings-compression-job-error">Error <code className="settings-compression-code">{job.errorCode}</code></p>}
                  {(review || job.status === 'failed') && <div className="storage-actions settings-compression-job-actions">
                    {review && <Button type="button" size="sm" variant="outline" aria-label={`Review ${label}`} disabled={readBlocked || Boolean(bulkAction)} onClick={() => setReviewJob(job)}>Review</Button>}
                    {job.status === 'failed' && <Button type="button" size="sm" variant="outline" aria-label={`Retry ${label}`} disabled={readBlocked || Boolean(retryingJob) || Boolean(bulkAction)} onClick={() => void retryJob(job)}>{retryingJob === job.id ? 'Retrying…' : 'Retry'}</Button>}
                  </div>}
                </li>
              })}
            </ul>}
        {moreError && <StorageNotice feedback={{ text: moreError, error: true }} />}
        {data.nextCursor && <div className="storage-actions settings-compression-pagination">
          <Button type="button" variant="outline" disabled={loading || loadingMore || Boolean(bulkAction)} onClick={() => void loadMore()}>
            {loadingMore ? 'Loading more…' : 'Load more'}
          </Button>
        </div>}
      </section>
      {isAdmin && <div className="flex gap-5 flex-wrap"><Link className="settings-link" to={filteredHash('workers', 'compression')}>Manage workers <ArrowRight size={15} /></Link><Link className="settings-link" to={filteredHash('jobs', 'compression')}>View jobs <ArrowRight size={15} /></Link></div>}
    </div>}

    <Dialog open={bulkConfirm && Boolean(data)} title="Replace selected originals?" description="Only jobs still ready for review will be replaced." className="storage-dialog"
      onClose={() => { if (!bulkAction) setBulkConfirm(false) }}>
      <div className="storage-stack">
        <div className="settings-compression-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>Replacement permanently deletes originals after verification. This cannot be undone.</p>
        </div>
        <p className="storage-meta">{selection.size} selected {selection.size === 1 ? 'job' : 'jobs'} will be processed. If a job changed before approval, the server skips it and keeps the latest state.</p>
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={bulkAction === 'replace'} onClick={() => setBulkConfirm(false)}>Cancel</Button>
          <Button type="button" variant="danger" disabled={bulkAction === 'replace' || readBlocked} onClick={() => void runBulk('replace')}>
            {bulkAction === 'replace' ? 'Replacing…' : 'Replace originals'}
          </Button>
        </div>
      </div>
    </Dialog>

    {reviewJob && <CompressionReview
      job={{
        id: reviewJob.id,
        fileId: reviewJob.fileId,
        name: reviewJob.name,
        mimeType: reviewJob.mimeType,
        outputMime: reviewJob.outputMime,
        originalBytes: reviewJob.originalBytes,
        outputBytes: reviewJob.outputBytes,
        expiresAt: reviewJob.expiresAt,
      }}
      onClose={closeReview}
      onChanged={reviewChanged}
    />}
  </div>
}

/** Admin compression workers: centralized registration and lifecycle (admin Workers). Data comes from the caller's own /compression overview, whose workers are scoped to the admin account. */
export function CompressionWorkersAdmin() {
  const [data, setData] = useState<CompressionOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [registerOpen, setRegisterOpen] = useState(false)
  const [workerDraft, setWorkerDraft] = useState<CompressionWorkerDraft>(blankWorkerDraft)
  const [workerError, setWorkerError] = useState('')
  const [workerFailed, setWorkerFailed] = useState(false)
  const [registering, setRegistering] = useState(false)
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const [workerFeedback, setWorkerFeedback] = useState<Feedback | null>(null)
  const [changingWorker, setChangingWorker] = useState<string | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<CompressionWorker | null>(null)
  const [revokeError, setRevokeError] = useState('')
  const requestRef = useRef<AbortController | null>(null)
  const sequenceRef = useRef(0)

  const reload = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const attempt = ++sequenceRef.current
    setLoading(true)
    setError('')
    void apiFetch<CompressionOverview>('/compression', { signal: controller.signal, cache: 'no-store' })
      .then((result) => {
        if (controller.signal.aborted || attempt !== sequenceRef.current) return
        setData(result)
      })
      .catch((reason) => {
        if (controller.signal.aborted || attempt !== sequenceRef.current) return
        setError(errorMessage(reason, 'Could not load compression workers.'))
      })
      .finally(() => {
        if (!controller.signal.aborted && attempt === sequenceRef.current) setLoading(false)
      })
  }, [])

  useEffect(() => {
    reload()
    return () => { requestRef.current?.abort() }
  }, [reload])

  const readBlocked = loading || Boolean(error)

  function openRegister() {
    if (readBlocked || changingWorker) return
    setWorkerDraft(blankWorkerDraft())
    setWorkerError('')
    setWorkerFailed(false)
    setRegisterOpen(true)
  }

  function closeRegister() {
    if (registering) return
    setRegisterOpen(false)
    setWorkerError('')
    setWorkerFailed(false)
    setWorkerDraft(blankWorkerDraft())
  }

  function toggleWorkerTask(task: CompressionTask, checked: boolean) {
    setWorkerError('')
    setWorkerDraft((previous) => ({
      ...previous,
      tasks: checked
        ? compressionTasks.filter((candidate) => candidate === task || previous.tasks.includes(candidate))
        : previous.tasks.filter((candidate) => candidate !== task),
    }))
  }

  async function registerWorker(event: FormEvent) {
    event.preventDefault()
    if (registering || workerFailed) return
    const config = validateCompressionWorkerDraft(workerDraft)
    if (typeof config === 'string') {
      setWorkerError(config)
      return
    }
    setRegistering(true)
    setWorkerError('')
    try {
      const registration = await apiFetch<{ token: string }>('/compression/workers', {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify(config),
      })
      if (!registration?.token) throw new Error('Registration returned no token')
      setRegisterOpen(false)
      setWorkerDraft(blankWorkerDraft())
      setWorkerError('')
      setWorkerFailed(false)
      setIssued({ name: config.name, token: registration.token })
      setCopyState('idle')
      setWorkerFeedback({ text: `${config.name} registered.` })
      reload()
    } catch {
      setWorkerFailed(true)
      setWorkerError('Could not confirm registration. Check the workers list before trying again. If a worker was created, revoke it before registering a replacement.')
      reload()
    } finally {
      setRegistering(false)
    }
  }

  function closeIssued() {
    setIssued(null)
    setCopyState('idle')
  }

  async function copyToken() {
    if (!issued) return
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable')
      await navigator.clipboard.writeText(issued.token)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
  }

  async function changeWorker(worker: CompressionWorker, action: CompressionWorkerAction) {
    if (worker.id === BUILTIN_COMPRESSION_WORKER_ID || changingWorker || readBlocked) return
    setChangingWorker(worker.id)
    setWorkerFeedback(null)
    setRevokeError('')
    try {
      await apiFetch(`/compression/workers/${encodeURIComponent(worker.id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      setData((previous) => previous ? {
        ...previous,
        workers: action === 'revoke'
          ? previous.workers.filter((candidate) => candidate.id !== worker.id)
          : previous.workers.map((candidate) => candidate.id === worker.id ? { ...candidate, paused: action === 'pause' } : candidate),
      } : previous)
      const message = action === 'pause' ? `${worker.name} paused.` : action === 'resume' ? `${worker.name} resumed.` : `${worker.name} revoked.`
      setWorkerFeedback({ text: message })
      if (action === 'revoke') setRevokeTarget(null)
    } catch (reason) {
      const message = errorMessage(reason, 'Could not change worker status. Refresh to check its current state.')
      if (action === 'revoke') setRevokeError(message)
      else setWorkerFeedback({ text: message, error: true })
      reload()
    } finally {
      setChangingWorker(null)
    }
  }

  return <div className="storage-stack settings-compression">
    <div className="storage-row">
      <div className="settings-compression-heading">
        <h3 className="font-semibold">Compression workers</h3>
        <p className="storage-meta">Built-in and external compression workers for this account. External workers receive lease-scoped access to original content, never storage credentials.</p>
      </div>
      <div className="storage-actions">
        <Button type="button" size="sm" variant="outline" onClick={reload} disabled={loading} aria-busy={loading}>
          <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
        </Button>
        <Button type="button" size="sm" disabled={readBlocked || Boolean(changingWorker)} onClick={openRegister}>
          <Plus size={16} aria-hidden="true" />Register worker
        </Button>
      </div>
    </div>
    {error && <div className="storage-row">
      <StorageNotice feedback={{ text: data ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={reload} disabled={loading}>{loading ? 'Retrying…' : 'Retry'}</Button>
    </div>}
    {loading && !data && <LoadingRegion label="Loading compression workers…" className="storage-stack">
      <Lines width="72%" /><Lines width="58%" />
    </LoadingRegion>}
    {data && <div className="storage-stack" aria-busy={loading}>
      <dl className="settings-compression-facts" aria-label="Compression route availability">
        {compressionTasks.map((task) => <div key={task}>
          <dt>{compressionTaskLabels[task]}</dt>
          <dd>{compressionAvailabilityLabel(data.workers, task)}</dd>
        </div>)}
      </dl>
      <p className="storage-meta">When no matching worker is online, jobs wait without consuming an attempt. Built-in video support may be disabled until configured.</p>
      <StorageNotice feedback={workerFeedback} />
      {data.workers.length === 0
        ? <CompactEmptyState illustration="workers" title="No compression workers available" description="Jobs wait until a matching built-in or external worker is online." />
        : <ul className="settings-compression-workers" aria-label="Compression workers">
          {data.workers.map((worker) => {
            const actions = compressionWorkerActions(worker)
            const builtin = worker.id === BUILTIN_COMPRESSION_WORKER_ID
            const online = worker.online && !worker.paused
            return <li key={worker.id} className="settings-compression-worker">
              <div className="storage-row">
                <div className="settings-compression-worker-main">
                  <div className="settings-compression-worker-name">
                    <p className="font-semibold">{worker.name}</p>
                    {builtin && <span className="settings-compression-badge">Built-in</span>}
                    <span className="settings-compression-status" data-online={online}>
                      <span className="settings-compression-dot" data-online={online} aria-hidden="true" />
                      {worker.paused ? 'Paused' : worker.online ? 'Online' : 'Offline'}
                    </span>
                  </div>
                  <p className="storage-meta">{formatCompressionTasks(worker.tasks)}</p>
                </div>
                {actions.length > 0 && <div className="storage-actions">
                  {actions.map((action) => <Button key={action} type="button" size="sm"
                    variant={action === 'revoke' ? 'danger' : 'outline'}
                    aria-label={`${compressionWorkerActionLabels[action]} ${worker.name}`}
                    disabled={readBlocked || Boolean(changingWorker)}
                    onClick={() => {
                      if (action === 'revoke') {
                        setWorkerFeedback(null)
                        setRevokeError('')
                        setRevokeTarget(worker)
                      } else {
                        void changeWorker(worker, action)
                      }
                    }}>{changingWorker === worker.id ? 'Updating…' : compressionWorkerActionLabels[action]}</Button>)}
                </div>}
              </div>
            </li>
          })}
        </ul>}
      {data.workers.some((worker) => worker.id !== BUILTIN_COMPRESSION_WORKER_ID) && <p className="storage-meta">Pausing or revoking a worker releases its unfinished jobs to other eligible workers.</p>}
    </div>}
    <p><Link className="settings-link" to={filteredHash('jobs', 'compression')}>View compression jobs <ArrowRight size={15} /></Link></p>

    <Dialog open={registerOpen} title="Register compression worker" description="External workers process leased compression jobs and need approved task grants." className="storage-dialog" onClose={closeRegister}>
      <form className="storage-stack" autoComplete="off" onSubmit={registerWorker}>
        <fieldset className="storage-stack" disabled={registering || workerFailed}>
          <label className="storage-field">Worker name
            <Input required maxLength={80} value={workerDraft.name}
              onChange={(event) => { setWorkerError(''); setWorkerDraft((previous) => ({ ...previous, name: event.target.value })) }} />
          </label>
          <fieldset className="settings-compression-task-choices">
            <legend className="font-semibold">Approved tasks</legend>
            {compressionTasks.map((task) => <label key={task} className="storage-check items-start">
              <input type="checkbox" value={task} checked={workerDraft.tasks.includes(task)} onChange={(event) => toggleWorkerTask(task, event.target.checked)} />
              <span>
                <strong className="block font-semibold">{compressionTaskLabels[task]}</strong>
                <span className="storage-meta block">{task === 'image.compress'
                  ? 'Encode compatible images as WebP when savings are at least 5%.'
                  : 'Encode compatible videos as MP4 (H.264/AAC) with fast start when savings are at least 5%.'}</span>
              </span>
            </label>)}
          </fieldset>
          <div className="settings-compression-warning" role="note">
            <AlertTriangle size={17} aria-hidden="true" />
            <p>Compression workers receive lease-scoped access to original image and video content for the approved tasks. They never receive storage credentials. Only register software you trust.</p>
          </div>
        </fieldset>
        <StorageNotice feedback={workerError ? { text: workerError, error: true } : null} />
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={registering} onClick={closeRegister}>{workerFailed ? 'Close' : 'Cancel'}</Button>
          {!workerFailed && <Button type="submit" disabled={registering}>{registering ? 'Registering…' : 'Register worker'}</Button>}
        </div>
      </form>
    </Dialog>

    <Dialog open={Boolean(issued)} title="Worker registered" description="Copy this one-time token now. It is not stored and cannot be shown again." className="storage-dialog" onClose={closeIssued}>
      {issued && <div className="storage-stack">
        <div className="storage-inset">
          <p className="font-semibold">{issued.name}</p>
          <p className="storage-meta">External compression worker · token shown once</p>
        </div>
        <label className="storage-field">Worker token
          <Input readOnly value={issued.token} autoComplete="off" spellCheck={false} onFocus={(event) => event.target.select()} />
        </label>
        <p className="storage-meta">Give this token to the worker over a secure channel. Revoke the worker in this list to invalidate it.</p>
        {copyState === 'error' && <StorageNotice feedback={{ text: 'Could not copy automatically. Select the token and copy it manually.', error: true }} />}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" onClick={() => void copyToken()}>
            {copyState === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
            {copyState === 'copied' ? 'Copied' : 'Copy token'}
          </Button>
          <Button type="button" onClick={closeIssued}>Done</Button>
        </div>
      </div>}
    </Dialog>

    <Dialog open={Boolean(revokeTarget)} title="Revoke worker?" description="This permanently disables the worker's credentials. To reconnect it, register a new worker." className="storage-dialog"
      onClose={() => { if (!changingWorker) { setRevokeError(''); setRevokeTarget(null) } }}>
      {revokeTarget && <div className="storage-stack">
        <p className="storage-inset font-semibold">{revokeTarget.name}</p>
        <p className="storage-meta">Any job leased by this worker is released to another eligible worker. No new jobs are granted to it.</p>
        {revokeError && <StorageNotice feedback={{ text: revokeError, error: true }} />}
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={Boolean(changingWorker)} onClick={() => { setRevokeError(''); setRevokeTarget(null) }}>Cancel</Button>
          <Button type="button" variant="danger" disabled={Boolean(changingWorker) || readBlocked} onClick={() => void changeWorker(revokeTarget, 'revoke')}>
            {changingWorker === revokeTarget.id ? 'Revoking…' : 'Revoke worker'}
          </Button>
        </div>
      </div>}
    </Dialog>
  </div>
}

/** Admin compression jobs: monitoring and retry for this account's jobs (admin Jobs). Review/replace stays in personal Compression. */
export function CompressionJobsAdmin() {
  const [data, setData] = useState<CompressionOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [moreError, setMoreError] = useState('')
  const [statusFilter, setStatusFilter] = useState<CompressionJobStatus | ''>('')
  const [jobFeedback, setJobFeedback] = useState<Feedback | null>(null)
  const [retryingJob, setRetryingJob] = useState<string | null>(null)
  const requestRef = useRef<AbortController | null>(null)
  const moreRequestRef = useRef<AbortController | null>(null)
  const sequenceRef = useRef(0)

  const loadFirst = useCallback(async (nextStatus: CompressionJobStatus | '') => {
    requestRef.current?.abort()
    moreRequestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const attempt = ++sequenceRef.current
    setLoading(true)
    setLoadingMore(false)
    setError('')
    setMoreError('')
    try {
      const result = await apiFetch<CompressionOverview>(compressionListPath({ status: nextStatus }), {
        signal: controller.signal,
        cache: 'no-store',
      })
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setData(result)
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setError(errorMessage(reason, 'Could not load compression jobs.'))
    } finally {
      if (!controller.signal.aborted && attempt === sequenceRef.current) setLoading(false)
    }
  }, [])

  const reload = useCallback(() => { void loadFirst(statusFilter) }, [loadFirst, statusFilter])

  useEffect(() => {
    void loadFirst(statusFilter)
    return () => { requestRef.current?.abort() }
  }, [statusFilter, loadFirst])

  useEffect(() => () => {
    requestRef.current?.abort()
    moreRequestRef.current?.abort()
  }, [])

  const readBlocked = loading || Boolean(error)

  async function loadMore() {
    if (!data?.nextCursor || loading || loadingMore) return
    const cursor = data.nextCursor
    moreRequestRef.current?.abort()
    const controller = new AbortController()
    moreRequestRef.current = controller
    const attempt = sequenceRef.current
    setMoreError('')
    setLoadingMore(true)
    try {
      const result = await apiFetch<CompressionOverview>(compressionListPath({ cursor, status: statusFilter }), {
        signal: controller.signal,
        cache: 'no-store',
      })
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setData((previous) => previous ? {
        ...previous,
        policy: result.policy,
        workers: result.workers,
        savedBytes: result.savedBytes,
        jobs: mergeCompressionJobs(previous.jobs, result.jobs),
        nextCursor: result.nextCursor,
      } : result)
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequenceRef.current) return
      setMoreError(errorMessage(reason, 'Could not load more compression jobs.'))
    } finally {
      if (!controller.signal.aborted && attempt === sequenceRef.current) setLoadingMore(false)
    }
  }

  function changeStatusFilter(next: CompressionJobStatus | '') {
    if (next === statusFilter) return
    setJobFeedback(null)
    setLoading(true)
    setData((previous) => previous ? { ...previous, jobs: [], nextCursor: null } : previous)
    setStatusFilter(next)
  }

  async function retryJob(job: CompressionJob) {
    if (retryingJob || readBlocked) return
    setRetryingJob(job.id)
    setJobFeedback(null)
    try {
      await apiFetch(`/compression/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST', body: JSON.stringify({}) })
      setJobFeedback({ text: `Retry queued for ${job.name || 'Untitled file'}.` })
      reload()
    } catch (reason) {
      setJobFeedback({ text: errorMessage(reason, `Could not retry ${job.name || 'this job'}.`), error: true })
    } finally {
      setRetryingJob(null)
    }
  }

  return <div className="storage-stack settings-compression">
    <div className="storage-row">
      <div className="settings-compression-heading">
        <h3 className="font-semibold">Compression jobs</h3>
        <p className="storage-meta">Monitoring and retry for compression jobs on this account. Approving replacements stays in your Compression settings.</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={reload} disabled={loading || loadingMore} aria-busy={loading}>
        <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
      </Button>
    </div>
    {error && <div className="storage-row">
      <StorageNotice feedback={{ text: data ? `${error} Showing the last known values — changes are paused until a refresh succeeds.` : error, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={reload} disabled={loading}>{loading ? 'Retrying…' : 'Retry'}</Button>
    </div>}
    {data ? <div className="storage-stack" aria-busy={loading}>
      <p className="storage-meta" role="status">{formatBytes(data.savedBytes)} saved · {data.jobs.length.toLocaleString()} shown.</p>
      <div className="settings-compression-toolbar">
        <label className="storage-field settings-compression-filter">Status
          <select value={statusFilter} onChange={(event) => changeStatusFilter(event.target.value as CompressionJobStatus | '')}>
            <option value="">All statuses</option>
            {compressionStatuses.map((status) => <option key={status} value={status}>{compressionStatusLabels[status]}</option>)}
          </select>
        </label>
      </div>
      <StorageNotice feedback={jobFeedback} />
      {loading && data.jobs.length === 0
        ? <LoadingRegion label="Loading compression jobs…" className="storage-stack">
          <Lines width="72%" /><Lines width="58%" /><Lines width="64%" />
        </LoadingRegion>
        : data.jobs.length === 0
          ? <CompactEmptyState illustration="jobs"
            title={statusFilter ? `No ${compressionStatusLabel(statusFilter).toLowerCase()} jobs` : 'No compression jobs yet'}
            description={statusFilter ? 'Try another status or refresh.' : 'Compression jobs appear here after automatic processing or manual requests from Files.'} />
          : <ul className="settings-compression-jobs" aria-label="Compression jobs">
            {data.jobs.map((job) => {
              const savings = compressionSavings(job.originalBytes, job.outputBytes)
              const savingsText = !savings ? '—' : savings.bytes > 0n ? `${formatBytes(savings.bytes)} (${savings.percent})` : `No savings (${savings.percent})`
              const label = job.name || 'Untitled file'
              return <li key={job.id} className="settings-compression-job" data-status={job.status} data-file-id={job.fileId}>
                <div className="settings-compression-job-head">
                  <span className="settings-compression-job-file">{label}</span>
                  <span className="settings-compression-badge">{compressionTaskLabel(job.task)}</span>
                  <span className="settings-compression-badge" data-status={job.status}>{compressionStatusLabel(job.status)}</span>
                </div>
                <dl className="settings-compression-job-meta">
                  <div><dt>Format</dt><dd>{job.mimeType}{job.outputMime ? ` → ${job.outputMime}` : ''}</dd></div>
                  <div><dt>Original</dt><dd>{formatBytes(job.originalBytes)}</dd></div>
                  <div><dt>Output</dt><dd>{formatBytes(job.outputBytes)}</dd></div>
                  <div><dt>Savings</dt><dd>{savingsText}</dd></div>
                  <div><dt>Created</dt><dd><TimeText value={job.createdAt} fallback="—" /></dd></div>
                  <div><dt>Expires</dt><dd><TimeText value={job.expiresAt} fallback="—" /></dd></div>
                </dl>
                {job.errorCode && <p className="settings-compression-job-error">Error <code className="settings-compression-code">{job.errorCode}</code></p>}
                {job.status === 'failed' && <div className="storage-actions settings-compression-job-actions">
                  <Button type="button" size="sm" variant="outline" aria-label={`Retry ${label}`} disabled={readBlocked || Boolean(retryingJob)} onClick={() => void retryJob(job)}>{retryingJob === job.id ? 'Retrying…' : 'Retry'}</Button>
                </div>}
              </li>
            })}
          </ul>}
      {moreError && <StorageNotice feedback={{ text: moreError, error: true }} />}
      {data.nextCursor && <div className="storage-actions settings-compression-pagination">
        <Button type="button" variant="outline" disabled={loading || loadingMore} onClick={() => void loadMore()}>
          {loadingMore ? 'Loading more…' : 'Load more'}
        </Button>
      </div>}
    </div> : loading && <LoadingRegion label="Loading compression jobs…" className="storage-stack">
      <Lines width="72%" /><Lines width="58%" /><Lines width="64%" />
    </LoadingRegion>}
    <p><Link className="settings-link" to="#compression">Open personal Compression <ArrowRight size={15} /></Link></p>
  </div>
}
