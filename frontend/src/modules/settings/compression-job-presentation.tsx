import type { ReactNode } from 'react'
import { formatBytes } from '@/lib/api'
import { SettingsJobRow } from './detail'
import { compressionJobLabel, compressionJobSavingsText, compressionSkipExplanation } from './compression-job-model'
import {
  compressionStatuses,
  compressionStatusLabel,
  compressionTaskLabel,
  formatCompressionDate,
  type CompressionJob,
  type CompressionJobStatus,
} from './compression'

export function CompressionJobTime({ value, fallback }: { value: string | null | undefined; fallback: string }) {
  if (value === null || value === undefined || value === '') return <>{fallback}</>
  if (!Number.isFinite(Date.parse(value))) return <>{fallback}</>
  return <time dateTime={value}>{formatCompressionDate(value)}</time>
}

export function CompressionJobDetails({ job }: { job: CompressionJob }) {
  const savingsText = compressionJobSavingsText(job)
  return <>
    <dl className="settings-compression-job-meta">
      <div><dt>Format</dt><dd>{job.mimeType}{job.outputMime === null ? '' : ` → ${job.outputMime}`}</dd></div>
      <div><dt>Original</dt><dd>{formatBytes(job.originalBytes)}</dd></div>
      <div><dt>Output</dt><dd>{job.outputBytes === null ? '—' : formatBytes(job.outputBytes)}</dd></div>
      <div><dt>Savings</dt><dd>{savingsText}</dd></div>
      <div><dt>Created</dt><dd><CompressionJobTime value={job.createdAt} fallback="—" /></dd></div>
      <div><dt>Expires</dt><dd><CompressionJobTime value={job.expiresAt} fallback="—" /></dd></div>
    </dl>
    {job.errorCode !== null && job.errorCode !== '' && <p className="settings-compression-job-error">
      {job.status === 'skipped' ? compressionSkipExplanation(job.errorCode) : 'Error'}{' '}
      <code className="settings-compression-code">{job.errorCode}</code>
    </p>}
  </>
}

export function CompressionJobRow({ job, children }: { job: CompressionJob; children?: ReactNode }) {
  const label = compressionJobLabel(job)
  return <SettingsJobRow fileId={job.fileId} file={label} task={compressionTaskLabel(job.task)} status={compressionStatusLabel(job.status)} tone={job.status}>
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
