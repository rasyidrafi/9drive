import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorText, type CompressionReviewProps } from './compression-review-model'

export type ReviewAction = 'replace' | 'discard'

export function useReviewAction({ job, onChanged, onClose }: CompressionReviewProps) {
  const [busy, setBusy] = useState<ReviewAction | null>(null)

  async function runAction(action: ReviewAction, onError: (message: string) => void) {
    if (busy !== null) return
    setBusy(action)
    try {
      await apiFetch<void>(`/compression/jobs/${encodeURIComponent(job.id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
    } catch (reason) {
      onError(
        errorText(
          reason,
          action === 'replace'
            ? 'Could not replace the original. Try again.'
            : 'Could not keep the original. Try again.',
        ),
      )
      setBusy(null)
      return
    }
    setBusy(null)
    onChanged()
    onClose()
  }

  return { busy, runAction }
}
