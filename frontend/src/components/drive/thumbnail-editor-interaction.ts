import { useLayoutEffect, useRef, type Dispatch, type KeyboardEvent, type PointerEvent, type SetStateAction } from 'react'
import { clamp, type CropGeometry, type Position } from './thumbnail-editor-geometry'

type ArtPointerEvent = PointerEvent<HTMLDivElement>
type Drag = { pointerId: number; offsetX: number; offsetY: number }
type InteractionOptions = {
  source: object
  geometry: CropGeometry
  position: Position
  setPosition: Dispatch<SetStateAction<Position>>
  isSaving: () => boolean
}

const FINE_KEY_STEP = 0.01
const COARSE_KEY_STEP = 0.1
const INCREASE_KEYS = ['ArrowRight', 'ArrowUp', 'PageUp']
const DECREASE_KEYS = ['ArrowLeft', 'ArrowDown', 'PageDown']
const PAGE_KEYS = ['PageUp', 'PageDown']

function keyboardDelta({ key, shiftKey }: KeyboardEvent<HTMLDivElement>) {
  const step = shiftKey || PAGE_KEYS.includes(key) ? COARSE_KEY_STEP : FINE_KEY_STEP
  if (INCREASE_KEYS.includes(key)) return step
  if (DECREASE_KEYS.includes(key)) return -step
  return 0
}

function keyboardPosition(event: KeyboardEvent<HTMLDivElement>, geometry: CropGeometry) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const { key } = event
  const { canMoveX, canMoveY } = geometry
  if (key === 'Home' || key === 'End') {
    const endpoint = key === 'End' ? 1 : 0
    return (current: Position) => ({
      horizontal: canMoveX ? endpoint : current.horizontal,
      vertical: canMoveY ? 1 - endpoint : current.vertical,
    })
  }
  const delta = keyboardDelta(event)
  if (delta === 0) return
  return (current: Position) => ({
    horizontal: canMoveX ? clamp(current.horizontal + delta) : current.horizontal,
    vertical: canMoveY ? clamp(current.vertical - delta) : current.vertical,
  })
}

function pointerPosition(event: ArtPointerEvent) {
  const rect = event.currentTarget.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  return { horizontal: (event.clientX - rect.left) / rect.width, vertical: (event.clientY - rect.top) / rect.height }
}

function dragOffset({ point, position, geometry }: { point: Position; position: Position; geometry: CropGeometry }) {
  const { frameWidth, frameHeight, travelX, travelY } = geometry
  const left = position.horizontal * travelX
  const top = position.vertical * travelY
  const inside = point.horizontal >= left && point.horizontal <= left + frameWidth
    && point.vertical >= top && point.vertical <= top + frameHeight
  return {
    offsetX: inside ? point.horizontal - left : frameWidth / 2,
    offsetY: inside ? point.vertical - top : frameHeight / 2,
  }
}

function releasePointer(node: HTMLDivElement | null, pointerId: number) {
  if (node?.hasPointerCapture(pointerId)) node.releasePointerCapture(pointerId)
}

function positionAfterDrag({ current, point, active, geometry }: { current: Position; point: Position; active: Drag; geometry: CropGeometry }) {
  return {
    horizontal: geometry.canMoveX ? clamp((point.horizontal - active.offsetX) / geometry.travelX) : current.horizontal,
    vertical: geometry.canMoveY ? clamp((point.vertical - active.offsetY) / geometry.travelY) : current.vertical,
  }
}

export function useCropInteraction({ source, geometry, position, setPosition, isSaving }: InteractionOptions) {
  const art = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  useLayoutEffect(() => () => { drag.current = null }, [source])

  function movePointer(event: ArtPointerEvent, active: Drag) {
    if (isSaving()) return
    const point = pointerPosition(event)
    if (!point) return
    setPosition(current => positionAfterDrag({ current, point, active, geometry }))
  }

  function onPointerDown(event: ArtPointerEvent) {
    if (!geometry.adjustable || isSaving() || drag.current || event.button !== 0) return
    const point = pointerPosition(event)
    if (!point) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    const active = { pointerId: event.pointerId, ...dragOffset({ point, position, geometry }) }
    drag.current = active
    event.currentTarget.setPointerCapture(event.pointerId)
    movePointer(event, active)
  }

  function onPointerMove(event: ArtPointerEvent) {
    const active = drag.current
    if (active?.pointerId === event.pointerId) movePointer(event, active)
  }

  function onPointerUp(event: ArtPointerEvent) {
    const active = drag.current
    if (active?.pointerId !== event.pointerId) return
    movePointer(event, active)
    drag.current = null
    releasePointer(event.currentTarget, event.pointerId)
  }

  function onPointerCancel(event: ArtPointerEvent) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!geometry.adjustable || isSaving()) return
    const update = keyboardPosition(event, geometry)
    if (!update) return
    event.preventDefault()
    setPosition(update)
  }

  function endDrag() {
    const active = drag.current
    drag.current = null
    if (active) releasePointer(art.current, active.pointerId)
  }

  return { endDrag, artBindings: { ref: art, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture: onPointerCancel, onKeyDown } }
}

export type ArtBindings = ReturnType<typeof useCropInteraction>['artBindings']
