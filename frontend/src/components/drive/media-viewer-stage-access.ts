import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { type PreviewAccess, type RecoveryState, requestPreviewAccess } from '@/lib/media-access'
import { useRecoveryPolling } from './media-viewer-recovery-poll'
import type { StageMediaState, StageRefs } from './media-viewer-stage-state'
import type { Media } from './media-viewer-types'

function sameRecovery(actual: PreviewAccess['recovery'], expected: Media['presentation']) {
  return (
    actual?.version === expected?.version &&
    actual?.mimeType === expected?.mimeType &&
    actual?.outcome === expected?.outcome
  )
}

function recoveryIdentity(recovery: Media['presentation']) {
  return JSON.stringify([recovery?.version, recovery?.mimeType, recovery?.outcome])
}

function acceptsRecovery(actual: PreviewAccess['recovery'], expected: Media['presentation']) {
  return expected === undefined || sameRecovery(actual, expected)
}

function obsoleteOriginal(result: PreviewAccess, selected: Media['presentation']) {
  return selected !== undefined && result.recovery === undefined
}

function acceptsSelections({ actual, required, selected }: {
  actual: PreviewAccess['recovery']; required: Media['presentation']; selected: Media['presentation']
}) {
  return acceptsRecovery(actual, required) && acceptsRecovery(actual, selected)
}

function matchesSource(version: string, reference: RefObject<string | undefined>) {
  return reference.current === undefined || reference.current === version
}

function requestAccess({
  fileId,
  invalidated,
  needOriginal,
  preferRecovery,
  requiredRecovery,
  selectedRecovery,
  onRecoveryMime,
  sourceVersionRef,
  setSourceVersion,
  setRecoveryState,
  invalidate,
  setRecoveryChecked,
  controllers,
  stopped,
  setAccess,
  setAccessFailed,
  setOriginalReady,
  setOriginalFailed,
}: {
  fileId: string
  invalidated: boolean
  needOriginal: boolean
  preferRecovery: boolean
  requiredRecovery: Media['presentation']
  selectedRecovery: RefObject<Media['presentation']>
  onRecoveryMime: (mimeType: string) => void
  sourceVersionRef: RefObject<string | undefined>
  setSourceVersion: (version: string) => void
  setRecoveryState: (value: RecoveryState | undefined) => void
  invalidate: () => void
  setRecoveryChecked: (checked: boolean) => void
  controllers: StageRefs['controllers']
  stopped: StageRefs['stopped']
  setAccess: StageMediaState['setAccess']
  setAccessFailed: StageMediaState['setAccessFailed']
  setOriginalReady: StageMediaState['setOriginalReady']
  setOriginalFailed: StageMediaState['setOriginalFailed']
}) {
  if (invalidated || (!needOriginal && !preferRecovery)) return undefined
  const controller = new AbortController()
  controllers.current.add(controller)
  void requestPreviewAccess(fileId, { signal: controller.signal, preferRecovery })
    .then(
      (result) => {
        if (controller.signal.aborted || stopped.current) return
        if (!matchesSource(result.version, sourceVersionRef)) {
          invalidate()
          return
        }
        sourceVersionRef.current = result.version
        setSourceVersion(result.version)
        if (obsoleteOriginal(result, selectedRecovery.current)) return
        if (!acceptsSelections({ actual: result.recovery, required: requiredRecovery, selected: selectedRecovery.current })) {
          setAccessFailed(true)
          return
        }
        if (preferRecovery) setRecoveryState(result.recoveryState)
        if (result.recovery) {
          onRecoveryMime(result.recovery.mimeType)
          selectedRecovery.current = result.recovery
          setOriginalReady(false)
          setOriginalFailed(false)
        }
        if (needOriginal || result.recovery) setAccess(result)
        setRecoveryChecked(true)
        setAccessFailed(false)
      },
      () => {
        if ((needOriginal || preferRecovery) && !controller.signal.aborted && !stopped.current)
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
  preferRecovery,
  requiredRecovery,
  onRecoveryMime,
  zoom,
  invalidated,
  attempt,
  refs,
  state,
  invalidate,
}: {
  fileId: string
  requireOriginal: boolean
  preferRecovery: boolean
  requiredRecovery: Media['presentation']
  onRecoveryMime: (mimeType: string) => void
  zoom: number
  invalidated: boolean
  attempt: number
  refs: StageRefs
  state: StageMediaState
  invalidate: () => void
}) {
  const { controllers, stopped } = refs
  const selectedRecovery = useRef<Media['presentation']>(undefined)
  const sourceVersionRef = useRef<string | undefined>(undefined)
  const [sourceVersion, setSourceVersion] = useState<string>()
  const [recoveryState, setRecoveryState] = useState<RecoveryState>()
  const [recoveryChecked, setRecoveryChecked] = useState(!preferRecovery)
  const {
    wantOriginal,
    mediumFailed,
    setAccess,
    setAccessFailed,
    setWantOriginal,
    setOriginalReady,
    setOriginalFailed,
  } = state
  if (zoom > 1 && !wantOriginal) setWantOriginal(true)
  const needOriginal = requireOriginal || wantOriginal || mediumFailed
  useEffect(() => {
    return requestAccess({
      fileId,
      invalidated,
      needOriginal,
      preferRecovery,
      requiredRecovery,
      selectedRecovery,
      onRecoveryMime,
      sourceVersionRef,
      setSourceVersion,
      setRecoveryState,
      invalidate,
      setRecoveryChecked,
      controllers,
      stopped,
      setAccess,
      setAccessFailed,
      setOriginalReady,
      setOriginalFailed,
    })
  }, [
    attempt,
    controllers,
    fileId,
    invalidated,
    invalidate,
    needOriginal,
    onRecoveryMime,
    preferRecovery,
    requiredRecovery,
    setAccess,
    setAccessFailed,
    setOriginalReady,
    setOriginalFailed,
    stopped,
  ])
  const onRecoveryResult = useCallback((result: PreviewAccess) => {
    if (selectedRecovery.current !== undefined) return false
    if (!acceptsRecovery(result.recovery, requiredRecovery) || !acceptsRecovery(result.recovery, selectedRecovery.current)) {
      setAccessFailed(true)
      setRecoveryState(undefined)
      return false
    }
    if (result.recovery) {
      onRecoveryMime(result.recovery.mimeType)
      selectedRecovery.current = result.recovery
      setOriginalReady(false)
      setOriginalFailed(false)
      setAccess(result)
      setRecoveryState(undefined)
      return false
    }
    setRecoveryState(result.recoveryState)
    return result.recoveryState?.state === 'checking'
  }, [onRecoveryMime, requiredRecovery, setAccess, setAccessFailed, setOriginalFailed, setOriginalReady])
  useRecoveryPolling({ fileId, sourceVersion, refs, invalidate, onResult: onRecoveryResult,
    enabled: preferRecovery && !invalidated && recoveryState?.state === 'checking' })
  return { needOriginal, recoveryChecked, recoveryState }
}

export function usePreviewRefresh({
  fileId,
  version,
  recovery,
  preferRecovery,
  refs,
}: {
  fileId: string
  version: string | undefined
  recovery: Media['presentation']
  preferRecovery: boolean
  refs: StageRefs
}) {
  const { controllers, stopped } = refs
  const expectedRecovery = recoveryIdentity(recovery)
  return useCallback(async () => {
    const isStopped = () => stopped.current
    if (isStopped()) throw new Error('Preview closed')
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const fresh = await requestPreviewAccess(fileId, {
        signal: controller.signal,
        preferRecovery,
      })
      if (isStopped() || controller.signal.aborted) throw new Error('Preview closed')
      if (fresh.version !== version || recoveryIdentity(fresh.recovery) !== expectedRecovery)
        throw new Error('The file has been replaced. Reopen it to continue.')
      return fresh.url
    } finally {
      controllers.current.delete(controller)
    }
  }, [controllers, fileId, preferRecovery, expectedRecovery, stopped, version])
}

export function useStageRetry(state: StageMediaState) {
  const { setWantOriginal, setAccess, setAccessFailed } = state
  const { setOriginalReady, setOriginalFailed, setAttempt } = state
  return useCallback(() => {
    setWantOriginal(true)
    if (!state.access?.recovery) setAccess(undefined)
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
    state.access?.recovery,
  ])
}

export function useStageAccess({
  fileId,
  requireOriginal,
  preferRecovery,
  requiredRecovery,
  onRecoveryMime,
  zoom,
  refs,
  state,
  invalidate,
}: {
  fileId: string
  requireOriginal: boolean
  preferRecovery: boolean
  requiredRecovery: Media['presentation']
  onRecoveryMime: (mimeType: string) => void
  zoom: number
  refs: StageRefs
  state: StageMediaState
  invalidate: () => void
}) {
  const { needOriginal, recoveryChecked, recoveryState } = useOriginalAccess({
    fileId,
    requireOriginal,
    preferRecovery,
    requiredRecovery,
    onRecoveryMime,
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
    recovery: state.access?.recovery,
    preferRecovery,
    refs,
  })
  const retry = useStageRetry(state)
  return { needOriginal: needOriginal || !!state.access?.recovery, recoveryChecked, recoveryState, refresh, retry }
}
