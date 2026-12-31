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
  void requestPreviewAccess(fileId, { signal: controller.signal, direct: 'auto' })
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
  setAccess,
}: {
  fileId: string
  version: string | undefined
  refs: StageRefs
  setAccess: StageMediaState['setAccess']
}) {
  const { controllers, stopped } = refs
  const refreshAccess = useCallback(async () => {
    const isStopped = () => stopped.current
    if (isStopped()) throw new Error('Preview closed')
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const fresh = await requestPreviewAccess(fileId, {
        signal: controller.signal,
        direct: 'auto',
      })
      if (isStopped() || controller.signal.aborted) throw new Error('Preview closed')
      if (fresh.version !== version)
        throw new Error('The file has been replaced. Reopen it to continue.')
      setAccess(previous => previous !== undefined && previous.version === fresh.version
        ? { ...previous, directUrl: fresh.directUrl, directExpiresAt: fresh.directExpiresAt }
        : previous)
      return fresh
    } finally {
      controllers.current.delete(controller)
    }
  }, [controllers, fileId, setAccess, stopped, version])
  const refresh = useCallback(async () => (await refreshAccess()).url, [refreshAccess])
  return { refresh, refreshAccess }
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
  const { refresh, refreshAccess } = usePreviewRefresh({
    fileId,
    version: state.access?.version,
    refs,
    setAccess: state.setAccess,
  })
  const retry = useStageRetry(state)
  return { needOriginal, refresh, refreshAccess, retry }
}
