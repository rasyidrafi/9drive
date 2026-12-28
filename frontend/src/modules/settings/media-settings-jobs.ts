import { useState } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { failedMediaJobCount, notifyMediaChanged, type MediaOverview } from './media'

type RetryJobsOptions = {
  data: MediaOverview | null
  loading: boolean
  hasError: boolean
  refresh: () => Promise<void>
  retry: (jobId?: string) => Promise<void>
}

export function useRetryFailedJobs({ data, loading, hasError, refresh, retry }: RetryJobsOptions) {
  const [pending, setPending] = useState<string | null>(null)
  const busy = pending !== null
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const failedCount = data ? failedMediaJobCount(data) : 0
  const readBlocked = loading || hasError

  async function retryFailed(jobId?: string) {
    if (data === null || busy || readBlocked || (jobId === undefined && failedCount === 0)) return
    setPending(jobId ?? 'all')
    setFeedback(null)
    try {
      await retry(jobId)
      setFeedback({ text: jobId === undefined ? 'Failed media jobs queued for retry.' : 'Thumbnail regeneration queued.' })
      notifyMediaChanged()
    } catch {
      setFeedback({
        text: 'Could not retry failed jobs. Refresh to check the current job counts.',
        error: true,
      })
      void refresh()
    } finally {
      setPending(null)
    }
  }

  return { busy, pending, feedback, failedCount, readBlocked, retryFailed }
}
