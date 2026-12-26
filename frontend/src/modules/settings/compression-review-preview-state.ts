import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorText } from './compression-review-model'

type PreviewResult = { attempt: number; token: string; error: string }

function readToken(data: unknown): string {
  if (typeof data !== 'object' || data === null || !('token' in data)) return ''
  return typeof data.token === 'string' ? data.token : ''
}

export function usePreviewComparison(jobId: string) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<PreviewResult | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<unknown>(`/compression/jobs/${encodeURIComponent(jobId)}/preview`, {
      method: 'POST',
      body: JSON.stringify({}),
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return
        const token = readToken(data)
        setResult({
          attempt,
          token,
          error: token ? '' : 'The server did not return a preview token.',
        })
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setResult({
          attempt,
          token: '',
          error: errorText(reason, 'Could not load previews. Try again.'),
        })
      })
    return () => controller.abort()
  }, [jobId, attempt])

  const currentResult = result?.attempt === attempt ? result : null
  return {
    attempt,
    loading: currentResult === null,
    token: currentResult?.token ?? '',
    error: currentResult?.error ?? '',
    retry: () => setAttempt((value) => value + 1),
  }
}
