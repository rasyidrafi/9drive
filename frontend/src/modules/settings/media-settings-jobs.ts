import { useState } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { failedMediaJobCount, notifyMediaChanged, type MediaOverview } from './media'

type RetryJobsOptions = {
  data: MediaOverview | null
  loading: boolean
  hasError: boolean
  refresh: () => Promise<void>
  retry: () => Promise<void>
}

export function useRetryFailedJobs({ data, loading, hasError, refresh, retry }: RetryJobsOptions) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const failedCount = data ? failedMediaJobCount(data) : 0
  const readBlocked = loading || hasError

  async function retryFailed() {
    if (data === null || busy || readBlocked || failedCount === 0) return
    setBusy(true)
    setFeedback(null)
    try {
      await retry()
      setFeedback({ text: 'Failed media jobs queued for retry.' })
      notifyMediaChanged()
    } catch {
      setFeedback({
        text: 'Could not retry failed jobs. Refresh to check the current job counts.',
        error: true,
      })
      void refresh()
    } finally {
      setBusy(false)
    }
  }

  return { busy, feedback, failedCount, readBlocked, retryFailed }
}
