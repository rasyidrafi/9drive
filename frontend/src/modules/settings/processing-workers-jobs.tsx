import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { useEffect, useState } from 'react'
import {
  formatCompressionDuration,
  formatCompressionEta,
  formatCompressionPercent,
} from './compression-job-model'
import { CompressionJobTime as ProcessingTime } from './compression-job-presentation'
import {
  BUILTIN_PROCESSING_WORKER_ID,
  processingTaskLabel,
  type ProcessingRegistryWorker,
} from './processing-workers'
import {
  PROCESSING_PROGRESS_MAX,
  isProcessingJobActive,
  processingActiveJobs,
  processingFailedJobs,
  processingJobElapsedSeconds,
  processingJobEtaSeconds,
  processingJobProgressPercent,
  processingJobStatusLabel,
  processingStatsRows,
  processingStatsTotals,
  type ProcessingJob,
  type ProcessingStat,
} from './processing-workers-activity'

const PROCESSING_PROGRESS_MIN = 0
const PROCESSING_ELAPSED_TICK_MS = 1_000

function useProcessingClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setInterval(() => setNow(Date.now()), PROCESSING_ELAPSED_TICK_MS)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function ProcessingJobProgress({ job }: { job: ProcessingJob }) {
  const percent = processingJobProgressPercent(job)
  const etaSeconds = processingJobEtaSeconds(job)
  if (percent === null && etaSeconds === null) return null
  return (
    <div className="settings-processing-job-progress">
      {percent !== null && (
        <div className="settings-processing-progress">
          <div className="settings-processing-progress-labels">
            <span>Progress</span>
            <span>{formatCompressionPercent(percent)}</span>
          </div>
          <div
            className="settings-processing-progress-track"
            role="progressbar"
            aria-label="Processing progress"
            aria-valuemin={PROCESSING_PROGRESS_MIN}
            aria-valuemax={PROCESSING_PROGRESS_MAX}
            aria-valuenow={percent}
            aria-valuetext={formatCompressionPercent(percent)}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}
      {etaSeconds !== null && (
        <p className="settings-processing-job-eta">
          ETA {formatCompressionEta(etaSeconds)}
        </p>
      )}
    </div>
  )
}

function ProcessingJobElapsed({ job }: { job: ProcessingJob }) {
  const active = isProcessingJobActive(job) && job.startedAt !== null
  const now = useProcessingClock(active)
  const elapsedSeconds = processingJobElapsedSeconds(job, now)
  if (elapsedSeconds === null) return null
  return (
    <div>
      <dt>Elapsed</dt>
      <dd>{formatCompressionDuration(elapsedSeconds)}</dd>
    </div>
  )
}

function jobWorkerName({
  job,
  workers,
}: {
  job: ProcessingJob
  workers: readonly ProcessingRegistryWorker[]
}): string {
  if (job.workerId === null) return 'Unassigned'
  if (job.workerId === BUILTIN_PROCESSING_WORKER_ID) return 'Unavailable worker'
  const worker = workers.find((candidate) => candidate.id === job.workerId)
  return worker?.name ?? job.workerId
}

function ProcessingJobRow({
  job,
  workers,
  mode,
}: {
  job: ProcessingJob
  workers: readonly ProcessingRegistryWorker[]
  mode: 'running' | 'failed'
}) {
  return (
    <li className="settings-processing-job">
      <div className="settings-processing-job-head">
        <p className="font-semibold">
          {processingTaskLabel(job.task)}{' '}
          <span className="settings-processing-badge" data-status={job.errorCode === 'RECOVERY_EXHAUSTED' && job.status === 'skipped' ? 'failed' : job.status}>
            {processingJobStatusLabel(job.status, job.errorCode)}
          </span>
        </p>
        <p className="storage-meta">Worker {jobWorkerName({ job, workers })}</p>
      </div>
      <p className="storage-meta">
        Job <code className="settings-processing-code">{job.id}</code>
      </p>
      {mode === 'running' && <ProcessingJobProgress job={job} />}
      <dl className="settings-processing-job-meta">
        <div>
          <dt>Created</dt>
          <dd>
            <ProcessingTime value={job.createdAt} fallback="—" />
          </dd>
        </div>
        {job.startedAt !== null && (
          <div>
            <dt>Started</dt>
            <dd>
              <ProcessingTime value={job.startedAt} fallback="—" />
            </dd>
          </div>
        )}
        {job.completedAt !== null && (
          <div>
            <dt>Completed</dt>
            <dd>
              <ProcessingTime value={job.completedAt} fallback="—" />
            </dd>
          </div>
        )}
        <ProcessingJobElapsed job={job} />
        {job.errorCode !== null && (
          <div>
            <dt>Error</dt>
            <dd>
              <code className="settings-processing-code">{job.errorCode}</code>
            </dd>
          </div>
        )}
      </dl>
      {mode === 'failed' && <p className="storage-meta">Check the worker is online and supports this task, then review its configuration. Share the job ID and error code with an administrator if the failure persists.</p>}
    </li>
  )
}

export function ProcessingPerformanceSection({
  stats,
}: {
  stats: readonly ProcessingStat[]
}) {
  const rows = processingStatsRows(stats)
  return (
    <section
      className="settings-processing-section storage-stack"
      aria-labelledby="processing-performance-title"
    >
      <div className="settings-processing-heading">
        <SettingsSectionTitle id="processing-performance-title">Performance</SettingsSectionTitle>
        <p className="storage-meta">
          Average run time excludes queue time. Counts cover up to 500 finished processing jobs and the latest 50 jobs per other queue.
        </p>
      </div>
      <ul className="settings-processing-stats" aria-label="Processing performance">
        {rows.map((stat) => (
          <li key={stat.task} className="settings-processing-stat">
            <strong className="font-semibold">{processingTaskLabel(stat.task)}</strong>
            <span className="storage-meta">
              {stat.completed.toLocaleString()} completed
            </span>
            <span
              className="storage-meta"
              data-tone={stat.failed > 0 ? 'bad' : undefined}
            >
              {stat.failed.toLocaleString()} failed
            </span>
            <span className="storage-meta">
              Average{' '}
              {stat.averageSeconds === null
                ? '—'
                : formatCompressionDuration(stat.averageSeconds)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function ProcessingRunningJobsSection({
  jobs,
  workers,
}: {
  jobs: readonly ProcessingJob[]
  workers: readonly ProcessingRegistryWorker[]
}) {
  const activeJobs = processingActiveJobs(jobs)
  return (
    <section
      className="settings-processing-section storage-stack"
      aria-labelledby="processing-running-title"
    >
      <div className="settings-processing-heading">
        <SettingsSectionTitle id="processing-running-title">Running jobs</SettingsSectionTitle>
        <p className="storage-meta">Live progress and ETA for active processing work.</p>
      </div>
      {activeJobs.length === 0 ? (
        <p className="storage-meta">No processing jobs are running.</p>
      ) : (
        <ul className="settings-processing-jobs" aria-label="Running processing jobs">
          {activeJobs.map((job) => (
            <ProcessingJobRow key={job.id} job={job} workers={workers} mode="running" />
          ))}
        </ul>
      )}
    </section>
  )
}

export function ProcessingFailuresSection({
  jobs,
  stats,
  workers,
}: {
  jobs: readonly ProcessingJob[]
  stats: readonly ProcessingStat[]
  workers: readonly ProcessingRegistryWorker[]
}) {
  const failedJobs = processingFailedJobs(jobs)
  const recordedFailed = processingStatsTotals(stats).failed
  const totalFailed = recordedFailed > failedJobs.length ? recordedFailed : failedJobs.length
  return (
    <section
      className="settings-processing-section storage-stack"
      aria-labelledby="processing-failures-title"
    >
      <div className="settings-processing-heading">
        <SettingsSectionTitle id="processing-failures-title">Failures</SettingsSectionTitle>
        <p className="storage-meta">
          {totalFailed.toLocaleString()} failed{' '}
          {totalFailed === 1 ? 'job' : 'jobs'} recorded across tasks. Only public error
          codes are shown.
        </p>
      </div>
      {failedJobs.length === 0 ? (
        <p className="storage-meta">No recent failed processing jobs.</p>
      ) : (
        <ul className="settings-processing-jobs" aria-label="Failed processing jobs">
          {failedJobs.map((job) => (
            <ProcessingJobRow key={job.id} job={job} workers={workers} mode="failed" />
          ))}
        </ul>
      )}
    </section>
  )
}
