import { useCallback, useEffect } from 'react'
import { requestPreviewAccess } from '@/lib/media-access'
import type { StageMediaState, StageRefs } from './media-viewer-stage-state'

function requestAccess({
  fileId,
  invalidated,
  needOriginal,
  controllers,
  stopped,
  setAccess,
  setAccessFailed,
}: {
  fileId: string
  invalidated: boolean
  needOriginal: boolean
  controllers: StageRefs['controllers']
  stopped: StageRefs['stopped']
  setAccess: StageMediaState['setAccess']
  setAccessFailed: StageMediaState['setAccessFailed']
}) {
  if (!needOriginal || invalidated) return undefined
  const controller = new AbortController()
  controllers.current.add(controller)
  void requestPreviewAccess(fileId, controller.signal)
    .then(
      (result) => {
        if (!controller.signal.aborted && !stopped.current) {
          setAccess(result)
          setAccessFailed(false)
        }
      },
      () => {
        if (!controller.signal.aborted && !stopped.current) setAccessFailed(true)
      },
    )
    .finally(() => controllers.current.delete(controller))
  return () => {
    controller.abort()
    controllers.current.delete(controller)
  }
}

export function useOriginalAccess({
  fileId,
  requireOriginal,
  zoom,
  invalidated,
  attempt,
  refs,
  state,
}: {
  fileId: string
  requireOriginal: boolean
  zoom: number
  invalidated: boolean
  attempt: number
  refs: StageRefs
  state: StageMediaState
}) {
  const { controllers, stopped } = refs
  const { wantOriginal, mediumFailed, setAccess, setAccessFailed, setWantOriginal } = state
  if (zoom > 1 && !wantOriginal) setWantOriginal(true)
  const needOriginal = requireOriginal || wantOriginal || mediumFailed
  useEffect(() => {
    return requestAccess({
      fileId,
      invalidated,
      needOriginal,
      controllers,
      stopped,
      setAccess,
      setAccessFailed,
    })
  }, [attempt, controllers, fileId, invalidated, needOriginal, setAccess, setAccessFailed, stopped])
  return needOriginal
}

export function usePreviewRefresh({
  fileId,
  version,
  refs,
}: {
  fileId: string
  version: string | undefined
  refs: StageRefs
}) {
  const { controllers, stopped } = refs
  return useCallback(async () => {
    const isStopped = () => stopped.current
    if (isStopped()) throw new Error('Preview closed')
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const fresh = await requestPreviewAccess(fileId, controller.signal)
      if (isStopped() || controller.signal.aborted) throw new Error('Preview closed')
      if (fresh.version !== version)
        throw new Error('The file has been replaced. Reopen it to continue.')
      return fresh.url
    } finally {
      controllers.current.delete(controller)
    }
  }, [controllers, fileId, stopped, version])
}

export function useStageRetry(state: StageMediaState) {
  const { setWantOriginal, setAccess, setAccessFailed } = state
  const { setOriginalReady, setOriginalFailed, setAttempt } = state
  return useCallback(() => {
    setWantOriginal(true)
    setAccess(undefined)
    setAccessFailed(false)
    setOriginalReady(false)
    setOriginalFailed(false)
    setAttempt((value) => value + 1)
  }, [setAccess, setAccessFailed, setAttempt, setOriginalFailed, setOriginalReady, setWantOriginal])
}

export function useStageAccess({
  fileId,
  requireOriginal,
  zoom,
  refs,
  state,
}: {
  fileId: string
  requireOriginal: boolean
  zoom: number
  refs: StageRefs
  state: StageMediaState
}) {
  const needOriginal = useOriginalAccess({
    fileId,
    requireOriginal,
    zoom,
    invalidated: state.invalidated,
    attempt: state.attempt,
    refs,
    state,
  })
  const refresh = usePreviewRefresh({ fileId, version: state.access?.version, refs })
  const retry = useStageRetry(state)
  return { needOriginal, refresh, retry }
}
