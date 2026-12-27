import { useCallback, useEffect, useRef, useState } from 'react'
import { onSessionChange } from '@/lib/auth'
import type { PreviewAccess } from '@/lib/media-access'

export const ambientWidth = 72
export const ambientHeight = 48
export const layerRanks = { thumbnail: 1, medium: 2, original: 3 }

export type StageDrag = { startX: number; startY: number; left: number; top: number } | null

export function useStageMediaState() {
  const [thumb, setThumb] = useState('')
  const [thumbReady, setThumbReady] = useState(false)
  const [preview, setPreview] = useState('')
  const [previewReady, setPreviewReady] = useState(false)
  const [mediumFailed, setMediumFailed] = useState(false)
  const [wantOriginal, setWantOriginal] = useState(false)
  const [access, setAccess] = useState<PreviewAccess>()
  const [accessFailed, setAccessFailed] = useState(false)
  const [originalReady, setOriginalReady] = useState(false)
  const [originalFailed, setOriginalFailed] = useState(false)
  const [invalidated, setInvalidated] = useState(false)
  const [attempt, setAttempt] = useState(0)
  return {
    thumb,
    setThumb,
    thumbReady,
    setThumbReady,
    preview,
    setPreview,
    previewReady,
    setPreviewReady,
    mediumFailed,
    setMediumFailed,
    wantOriginal,
    setWantOriginal,
    access,
    setAccess,
    accessFailed,
    setAccessFailed,
    originalReady,
    setOriginalReady,
    originalFailed,
    setOriginalFailed,
    invalidated,
    setInvalidated,
    attempt,
    setAttempt,
  }
}

export type StageMediaState = ReturnType<typeof useStageMediaState>

export function useStageRefs() {
  const image = useRef<HTMLImageElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const ambient = useRef<HTMLCanvasElement>(null)
  const drag = useRef<StageDrag>(null)
  const controllers = useRef(new Set<AbortController>())
  const stopped = useRef(false)
  const paintedRank = useRef(0)
  return { image, stage, ambient, drag, controllers, stopped, paintedRank }
}

export type StageRefs = ReturnType<typeof useStageRefs>

export function useStageInvalidation({ refs, state }: { refs: StageRefs; state: StageMediaState }) {
  const { image, stage, ambient, controllers, stopped } = refs
  const { setThumb, setPreview, setAccess, setInvalidated } = state
  const invalidate = useCallback(() => {
    stopped.current = true
    for (const controller of controllers.current) controller.abort()
    image.current?.removeAttribute('src')
    stage.current
      ?.querySelectorAll('img, iframe')
      .forEach((element) => element.removeAttribute('src'))
    stage.current?.querySelectorAll('video').forEach((element) => {
      try {
        element.pause()
      } catch {
        /* WHY: Already detached. */
      }
      element.removeAttribute('src')
      try {
        element.load()
      } catch {
        /* WHY: Already detached. */
      }
    })
    ambient.current?.getContext('2d')?.clearRect(0, 0, ambientWidth, ambientHeight)
    setThumb('')
    setPreview('')
    setAccess(undefined)
    setInvalidated(true)
  }, [ambient, controllers, image, setAccess, setInvalidated, setPreview, setThumb, stage, stopped])
  useEffect(() => {
    const activeControllers = controllers.current
    stopped.current = false
    const unsubscribe = onSessionChange(invalidate)
    return () => {
      stopped.current = true
      unsubscribe()
      for (const controller of activeControllers) controller.abort()
      activeControllers.clear()
    }
  }, [controllers, invalidate, stopped])
  return invalidate
}
