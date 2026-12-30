import { type RefObject, useCallback, useEffect, useRef } from 'react'
import { requestPreviewAccess } from '@/lib/media-access'
import type { StageMediaState, StageRefs } from './media-viewer-stage-state'

function matchesSource(version: string, reference: RefObject<string | undefined>) {
  return reference.current === undefined || reference.current === version
}

function requestAccess({
  fileId,
  invalidated,
  needOriginal,
  sourceVersionRef,
  invalidate,
  controllers,
  stopped,
  setAccess,
  setAccessFailed,
}: {
  fileId: string
  invalidated: boolean
  needOriginal: boolean
  sourceVersionRef: RefObject<string | undefined>
  invalidate: () => void
  controllers: StageRefs['controllers']
  stopped: StageRefs['stopped']
  setAccess: StageMediaState['setAccess']
  setAccessFailed: StageMediaState['setAccessFailed']
}) {
  if (invalidated || !needOriginal) return undefined
  const controller = new AbortController()
  controllers.current.add(controller)
  void requestPreviewAccess(fileId, { signal: controller.signal })
    .then(
      (result) => {
        if (controller.signal.aborted || stopped.current) return
        if (!matchesSource(result.version, sourceVersionRef)) {
          invalidate()
          return
        }
        sourceVersionRef.current = result.version
        setAccess(result)
        setAccessFailed(false)
      },
      () => {
        if (!controller.signal.aborted && !stopped.current)
          setAccessFailed(true)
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
  invalidate,
}: {
  fileId: string
  requireOriginal: boolean
  zoom: number
  invalidated: boolean
  attempt: number
  refs: StageRefs
  state: StageMediaState
  invalidate: () => void
}) {
  const { controllers, stopped } = refs
  const sourceVersionRef = useRef<string | undefined>(undefined)
  const {
    wantOriginal,
    mediumFailed,
    setAccess,
    setAccessFailed,
    setWantOriginal,
  } = state
  if (zoom > 1 && !wantOriginal) setWantOriginal(true)
  const needOriginal = requireOriginal || wantOriginal || mediumFailed
  useEffect(() => {
    return requestAccess({
      fileId,
      invalidated,
      needOriginal,
      sourceVersionRef,
      invalidate,
      controllers,
      stopped,
      setAccess,
      setAccessFailed,
    })
  }, [
    attempt,
    controllers,
    fileId,
    invalidated,
    invalidate,
    needOriginal,
    setAccess,
    setAccessFailed,
    stopped,
  ])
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
      const fresh = await requestPreviewAccess(fileId, {
        signal: controller.signal,
      })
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
  }, [
    setAccess,
    setAccessFailed,
    setAttempt,
    setOriginalFailed,
    setOriginalReady,
    setWantOriginal,
  ])
}

export function useStageAccess({
  fileId,
  requireOriginal,
  zoom,
  refs,
  state,
  invalidate,
}: {
  fileId: string
  requireOriginal: boolean
  zoom: number
  refs: StageRefs
  state: StageMediaState
  invalidate: () => void
}) {
  const needOriginal = useOriginalAccess({
    fileId,
    requireOriginal,
    zoom,
    invalidated: state.invalidated,
    attempt: state.attempt,
    refs,
    state,
    invalidate,
  })
  const refresh = usePreviewRefresh({
    fileId,
    version: state.access?.version,
    refs,
  })
  const retry = useStageRetry(state)
  return { needOriginal, refresh, retry }
}
