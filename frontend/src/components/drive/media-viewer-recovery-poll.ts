import { useEffect } from 'react'
import { type PreviewAccess, requestPreviewAccess } from '@/lib/media-access'
import type { StageRefs } from './media-viewer-stage-state'

export const RECOVERY_POLL_INTERVAL_MS = 30_000

type PollOptions = {
  fileId: string
  sourceVersion: string | undefined
  enabled: boolean
  refs: StageRefs
  invalidate: () => void
  onResult: (result: PreviewAccess) => boolean
}

export function useRecoveryPolling({ fileId, sourceVersion, enabled, refs, invalidate, onResult }: PollOptions) {
  const { controllers, stopped } = refs
  useEffect(() => {
    if (!enabled || sourceVersion === undefined) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let request: AbortController | undefined
    function schedule() {
      if (active) timer = setTimeout(() => void poll(), RECOVERY_POLL_INTERVAL_MS)
    }
    function cancelled(controller?: AbortController) {
      return !active || stopped.current || controller?.signal.aborted === true
    }
    function accept(result: PreviewAccess) {
      if (result.version !== sourceVersion) { invalidate(); return false }
      return onResult(result)
    }
    async function poll() {
      if (cancelled()) return
      const controller = new AbortController()
      request = controller
      controllers.current.add(controller)
      try {
        const result = await requestPreviewAccess(fileId, { signal: controller.signal, preferRecovery: true })
        if (!cancelled(controller) && accept(result)) schedule()
      } catch {
        if (!cancelled(controller)) schedule()
      } finally {
        controllers.current.delete(controller)
        if (request === controller) request = undefined
      }
    }
    schedule()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
      request?.abort()
    }
  }, [controllers, enabled, fileId, invalidate, onResult, sourceVersion, stopped])
}
