import { useEffect, useState, type ReactNode } from 'react'
import { apiFetch, formatBytes } from '@/lib/api'
import { SettingsJobRow } from './detail'
import {
  COMPRESSION_PROGRESS_MAX,
  COMPRESSION_PROGRESS_MIN,
  compressionJobElapsedSeconds,
  compressionJobEtaSeconds,
  compressionJobLabel,
  compressionJobProgressPercent,
  compressionJobProgressSummary,
  compressionJobSavingsText,
  compressionSkipExplanation,
  compressionStageLabel,
  compressionTransferSummary,
  formatCompressionDuration,
  formatCompressionEta,
  formatCompressionPercent,
} from './compression-job-model'
import {
  compressionStatuses,
  compressionStatusLabel,
  compressionTaskLabel,
  compressionTasks,
  formatCompressionDate,
  type CompressionJob,
  type CompressionJobStatus,
  type CompressionTask,
} from './compression'

export const COMPRESSION_ELAPSED_TICK_MS = 1_000

export function CompressionJobTime({ value, fallback }: { value: string | null | undefined; fallback: string }) {
  if (value === null || value === undefined || value === '') return <>{fallback}</>
  if (!Number.isFinite(Date.parse(value))) return <>{fallback}</>
  return <time dateTime={value}>{formatCompressionDate(value)}</time>
}

function useCompressionClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setInterval(() => setNow(Date.now()), COMPRESSION_ELAPSED_TICK_MS)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function StageMeter({ stage, percent }: { stage: string; percent: number | null }) {
  if (percent === null) return stage === '' ? null : <p>{stage}</p>
  return (
    <div className="settings-compression-progress">
      <div className="settings-compression-progress-labels">
        <span>{stage || 'Progress'}</span>
        <span>{formatCompressionPercent(percent)}</span>
      </div>
      <div
        className="settings-compression-progress-track"
        role="progressbar"
        aria-label={stage || 'Compression progress'}
        aria-valuemin={COMPRESSION_PROGRESS_MIN}
        aria-valuemax={COMPRESSION_PROGRESS_MAX}
        aria-valuenow={percent}
        aria-valuetext={formatCompressionPercent(percent)}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

function CompressionJobProgress({ job }: { job: CompressionJob }) {
  const percent = compressionJobProgressPercent(job)
  const etaSeconds = compressionJobEtaSeconds(job)
  const stage = compressionStageLabel(job)
  const transfer = compressionTransferSummary(job)
  if (percent === null && etaSeconds === null && stage === '') return null
  return (
    <div className="settings-compression-job-progress">
      <StageMeter stage={stage} percent={percent} />
      {transfer !== '' && <p className="settings-compression-job-eta">{transfer}</p>}
      {etaSeconds !== null && (
        <p className="settings-compression-job-eta">{stage === '' ? 'ETA' : 'Stage ETA'} {formatCompressionEta(etaSeconds)}</p>
      )}
    </div>
  )
}

function CompressionJobElapsed({ job }: { job: CompressionJob }) {
  const now = useCompressionClock(job.status === 'leased')
  const elapsedSeconds = compressionJobElapsedSeconds(job, now)
  if (elapsedSeconds === null) return null
  return (
    <div>
      <dt>Elapsed</dt>
      <dd>{formatCompressionDuration(elapsedSeconds)}</dd>
    </div>
  )
}

function RetainedCopy({ id }: { id: string }) {
  const [failed, setFailed] = useState(false)
  async function download() {
    setFailed(false)
    try {
      const ticket = await apiFetch<{ url: string }>(`/compression/jobs/${encodeURIComponent(id)}/derivative`, { method: 'POST' })
      const target = new URL(ticket.url)
      if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') throw new Error('Invalid download')
      window.location.assign(target.href)
    } catch {
      setFailed(true)
    }
  }
  return <div>
    <p>Original preserved. The compressed copy is stored separately.</p>
    <button type="button" onClick={() => { void download() }}>Download compressed copy</button>
    {failed && <p role="alert">Download unavailable. Try again.</p>}
  </div>
}

function CompressionJobError({ job }: { job: CompressionJob }) {
  if (job.errorCode === null || job.errorCode === '') return null
  const explain = job.status === 'skipped' || job.status === 'failed'
  return <p className="settings-compression-job-error">
    {explain ? compressionSkipExplanation(job.errorCode) : 'Error'}{' '}
    <code className="settings-compression-code">{job.errorCode}</code>
  </p>
}

export function CompressionJobDetails({ job }: { job: CompressionJob }) {
  const savingsText = compressionJobSavingsText(job)
  return <>
    <CompressionJobProgress job={job} />
    {job.status === 'waiting' && <p role="status">Waiting for a matching worker. The original remains unchanged.</p>}
    {job.partialFrames != null && <p role="status">Incomplete output: {job.partialFrames} verified frames. The remaining frames are missing.</p>}
    {job.retainedCopy === true && <RetainedCopy id={job.id} />}
    <dl className="settings-compression-job-meta">
      <div><dt>Format</dt><dd>{job.mimeType}{job.outputMime === null ? '' : ` → ${job.outputMime}`}</dd></div>
      <div><dt>Original</dt><dd>{formatBytes(job.originalBytes)}</dd></div>
      <div><dt>Output</dt><dd>{job.outputBytes === null ? '—' : formatBytes(job.outputBytes)}</dd></div>
      <div><dt>{job.retainedCopy === true ? 'Size difference' : 'Savings'}</dt><dd>{savingsText}</dd></div>
      <div><dt>Created</dt><dd><CompressionJobTime value={job.createdAt} fallback="—" /></dd></div>
      <div><dt>Queued</dt><dd><CompressionJobTime value={job.queuedAt} fallback="—" /></dd></div>
      <div><dt>Started</dt><dd><CompressionJobTime value={job.startedAt} fallback="—" /></dd></div>
      <div><dt>Processing finished</dt><dd><CompressionJobTime value={job.processingFinishedAt} fallback="—" /></dd></div>
      <div><dt>Completed</dt><dd><CompressionJobTime value={job.completedAt} fallback="—" /></dd></div>
      <CompressionJobElapsed job={job} />
      <div><dt>Expires</dt><dd><CompressionJobTime value={job.expiresAt} fallback="—" /></dd></div>
    </dl>
    <CompressionJobError job={job} />
  </>
}

export function CompressionJobRow({ job, children }: { job: CompressionJob; children?: ReactNode }) {
  const label = compressionJobLabel(job)
  const note = compressionJobProgressSummary(job)
  const originalKept = job.status === 'skipped' && job.errorCode === 'INSUFFICIENT_SAVINGS'
  return <SettingsJobRow fileId={job.fileId} file={label} task={compressionTaskLabel(job.task)} status={originalKept ? 'Original kept' : compressionStatusLabel(job.status)} tone={job.status} note={note === '' ? undefined : note}>
    <CompressionJobDetails job={job} />
    {children}
  </SettingsJobRow>
}

export function CompressionJobStatusFilter({ value, disabled, onChange }: {
  value: CompressionJobStatus | ''
  disabled?: boolean
  onChange: (next: CompressionJobStatus | '') => void
}) {
  return <label className="storage-field settings-compression-filter"><span className="sr-only">Status</span>
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as CompressionJobStatus | '')}>
      <option value="">All statuses</option>
      {compressionStatuses.map((status) => <option key={status} value={status}>{compressionStatusLabel(status)}</option>)}
    </select>
  </label>
}

export function CompressionJobTypeFilter({ value, disabled, onChange }: {
  value: CompressionTask | ''
  disabled?: boolean
  onChange: (next: CompressionTask | '') => void
}) {
  return <label className="storage-field settings-compression-filter"><span className="sr-only">Type</span>
    <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as CompressionTask | '')}>
      <option value="">All types</option>
      {compressionTasks.map((task) => <option key={task} value={task}>{compressionTaskLabel(task)}</option>)}
    </select>
  </label>
}
