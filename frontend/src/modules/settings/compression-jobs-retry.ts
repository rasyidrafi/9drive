import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import type { CompressionJob } from './compression'
import { compressionJobLabel } from './compression-job-model'

export function useCompressionRetry({
  reload,
  readBlocked,
}: {
  reload: () => void
  readBlocked: boolean
}) {
  const [jobFeedback, setJobFeedback] = useState<Feedback | null>(null)
  const [retryingJob, setRetryingJob] = useState<string | null>(null)
  async function retryJob(job: CompressionJob) {
    if (retryingJob !== null || readBlocked) return
    setRetryingJob(job.id)
    setJobFeedback(null)
    try {
      await apiFetch(`/compression/jobs/${encodeURIComponent(job.id)}/retry`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      setJobFeedback({ text: `Retry queued for ${compressionJobLabel(job)}.` })
      reload()
    } catch (reason) {
      setJobFeedback({
        text: errorMessage(reason, `Could not retry ${job.name === '' ? 'this job' : job.name}.`),
        error: true,
      })
    } finally {
      setRetryingJob(null)
    }
  }
  return { jobFeedback, setJobFeedback, retryingJob, retryJob }
}
