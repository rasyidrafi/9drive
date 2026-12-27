import { useEffect, useMemo, useState } from 'react'
import { isPeopleAccessDenied, isStaleError, peopleApi, type LinkPreview } from './api'
import { usePeopleWithdrawal } from './profile-label-context'

type PreviewTarget = { identityId: string; clusterId: string; revision: number }
type PreviewResult = { state: 'ready'; preview: LinkPreview } | { state: 'stale' | 'failed' }

type PreviewRequest = { selection: PreviewTarget; retry: number }

export function useLinkPreview(selection: PreviewTarget | null) {
  const withdraw = usePeopleWithdrawal()
  const [attempt, setAttempt] = useState(0)
  const request = useMemo<PreviewRequest | null>(() => selection === null ? null : { selection, retry: attempt }, [selection, attempt])
  const [stored, setStored] = useState<{ request: PreviewRequest; result: PreviewResult } | null>(null)
  useEffect(() => {
    if (request === null) return
    const controller = new AbortController()
    const { signal } = controller
    peopleApi.previewLink({ ...request.selection, signal }).then(preview => {
      if (signal.aborted) return
      const result: PreviewResult = preview.revision === request.selection.revision ? { state: 'ready', preview } : { state: 'stale' }
      setStored({ request, result })
    }).catch((error: unknown) => {
      if (signal.aborted) return
      if (isPeopleAccessDenied(error)) withdraw?.()
      setStored({ request, result: { state: isStaleError(error) ? 'stale' : 'failed' } })
    })
    return () => controller.abort()
  }, [request, withdraw])
  const result = stored !== null && stored.request === request ? stored.result : null
  return { result, retry: () => setAttempt(value => value + 1) }
}
