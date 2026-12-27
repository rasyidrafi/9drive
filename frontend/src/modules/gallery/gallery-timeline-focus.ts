import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, RefObject } from 'react'
import { timelineFileAt, timelineIndexOf, timelineItemRow, timelineScrollTop, timelineVirtualTop, type timelineLayout, type TimelineData } from '@/lib/gallery-virtualization'
import { readTileFocus, type TileFocus } from './gallery-timeline-navigation'

const FOCUS_TOP_MARGIN_PX = 8
const FOCUS_BOTTOM_MARGIN_PX = 6

type FocusOptions = { data: TimelineData; layout: ReturnType<typeof timelineLayout>; height: number; measure: () => void; fallbackFocus: RefObject<HTMLButtonElement | null> }

export function useGalleryTimelineFocus(canvasRef: RefObject<HTMLElement | null>, options: FocusOptions) {
  const controls = useTileControls()
  const lightbox = useLightboxFocus(canvasRef, { ...options, setFocused: controls.setFocused })
  const committedOpener = useRef<string | null>(null)
  const pinnedId = lightbox.opener ?? controls.focused?.id
  const pinnedIndex = pinnedId === undefined ? undefined : timelineIndexOf(options.data, pinnedId)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const opener = committedOpener.current
    committedOpener.current = lightbox.opener
    const closing = opener !== null && lightbox.opener === null
    const target = closing ? { id: opener, control: 'open' } as const : controls.getPendingFocus()
    const restoring = target ?? focusToRestore(controls, lightbox.previewId)
    if (!canvas || !restoring) return
    const index = timelineIndexOf(options.data, restoring.id)
    controls.clearPendingFocus()
    tileButton(canvas, { index, control: restoring.control }).focus({ preventScroll: true })
    if (index === undefined) {
      if (!closing) controls.clearFocus()
    } else if (target) scrollToTile(canvas, { ...options, index })
  })

  return { ...lightbox, pinnedIndex, focusTile: controls.focusTile,
    onFocusCapture: controls.onFocusCapture, onBlurCapture: controls.onBlurCapture }
}

function useTileControls() {
  const [focused, setFocused] = useState<TileFocus | null>(null)
  const focusedElementRef = useRef<HTMLElement | null>(null)
  const pendingFocus = useRef<TileFocus | null>(null)
  const focusTile = useCallback((target: TileFocus) => {
    pendingFocus.current = target
    setFocused(target)
  }, [])

  function clearFocus() { setFocused(null) }
  function getPendingFocus() { return pendingFocus.current }
  function clearPendingFocus() { pendingFocus.current = null }

  function onFocusCapture(event: FocusEvent<HTMLElement>) {
    const target = readTileFocus(event.target)
    if (!target || !(event.target instanceof HTMLElement)) return
    focusedElementRef.current = event.target
    setFocused((current) => current?.id === target.id && current.control === target.control ? current : target)
  }

  function clearTrackedFocus() {
    focusedElementRef.current = null
    clearFocus()
  }

  function onBlurCapture(event: FocusEvent<HTMLElement>) {
    if (event.relatedTarget instanceof Node) {
      if (!event.currentTarget.contains(event.relatedTarget)) clearTrackedFocus()
      return
    }
    /* WHY: Blank-space clicks can blur without a related target.
     * Only keep that tile pinned if React is replacing it. */
    const blurred = event.target
    queueMicrotask(() => {
      if (focusedElementRef.current === blurred && blurred.isConnected && !blurred.matches(':disabled') && document.activeElement !== blurred) {
        clearTrackedFocus()
      }
    })
  }

  return { focused, setFocused, focusedElementRef, getPendingFocus, clearPendingFocus, focusTile, clearFocus, onFocusCapture, onBlurCapture }
}

function useLightboxFocus(canvasRef: RefObject<HTMLElement | null>, { data, fallbackFocus, setFocused }: Pick<FocusOptions, 'data' | 'fallbackFocus'> & { setFocused: (target: TileFocus | null) => void }) {
  const [lightbox, setLightbox] = useState<{ id: string; opener: string } | null>(null)
  const previewId = lightbox?.id ?? null
  const opener = lightbox?.opener ?? null
  const previewIndex = previewId === null ? undefined : timelineIndexOf(data, previewId)
  const preview = previewIndex === undefined ? null : timelineFileAt(data, previewIndex)

  function closePreview() {
    if (!lightbox) return
    setLightbox(null)
    const { opener } = lightbox
    setFocused(timelineIndexOf(data, opener) === undefined ? null : { id: opener, control: 'open' })
  }
  const openPreview = useCallback((id: string) => setLightbox({ id, opener: id }), [])
  const setPreviewId = useCallback((id: string) => setLightbox(current => current && { ...current, id }), [])

  // WHY: Drop a removed preview before committing, with its surviving opener pinned for focus restoration.
  if (lightbox && previewIndex === undefined) closePreview()

  const restoreFallback = useEffectEvent(() => {
    if (document.activeElement === document.body) fallbackFocus.current?.focus({ preventScroll: true })
  })
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    return () => {
      if (opener === null && !canvas?.contains(document.activeElement)) return
      // WHY: An empty refresh can remove the entire timeline and its lightbox.
      queueMicrotask(() => {
        if (!canvas?.isConnected) restoreFallback()
      })
    }
  }, [canvasRef, opener])

  return { previewId, preview, previewIndex, opener, setPreviewId, openPreview, closePreview }
}

function focusToRestore({ focused, focusedElementRef }: ReturnType<typeof useTileControls>, previewId: string | null) {
  const oldControl = focusedElementRef.current
  if (previewId !== null || !oldControl) return null
  /* WHY: Reflow can replace a focused tile. Restore it without stealing
   * focus from a toolbar button or an open dialog. */
  const active = document.activeElement
  const lostFocus = (!oldControl.isConnected && active === document.body) ||
    (oldControl.matches(':disabled') && (active === oldControl || active === document.body))
  return lostFocus ? focused : null
}

function tileButton(canvas: HTMLElement, { index, control }: { index?: number; control: TileFocus['control'] }) {
  const tile = index === undefined ? null : canvas.querySelector(`[data-gallery-index="${index}"]`)
  return tile?.querySelector<HTMLElement>(`[data-gallery-control="${control}"]:not(:disabled)`) ??
    tile?.querySelector<HTMLElement>('.gallery-open') ?? canvas
}

function scrollToTile(canvas: HTMLElement, { layout, index, height, measure }: Pick<FocusOptions, 'layout' | 'height' | 'measure'> & { index: number }) {
  const row = timelineItemRow(layout, index)
  const rawTop = -canvas.getBoundingClientRect().top
  const top = timelineVirtualTop(layout, { scrollTop: rawTop, viewportHeight: height })
  const masthead = document.querySelector('.folio-masthead')?.getBoundingClientRect().height ?? 0
  const margin = masthead + layout.metrics.headingHeight + FOCUS_TOP_MARGIN_PX
  const desiredTop = row.top < top + margin ? row.top - margin
    : Math.max(top, row.top + layout.rowHeight - height + FOCUS_BOTTOM_MARGIN_PX)
  if (desiredTop === top) return
  window.scrollBy({ top: timelineScrollTop(layout, { virtualTop: desiredTop, viewportHeight: height }) - rawTop, behavior: 'instant' })
  measure()
}
