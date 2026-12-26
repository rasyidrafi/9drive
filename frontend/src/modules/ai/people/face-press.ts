import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react'
import type { Face } from './api'

const LONG_PRESS_MS = 500

type FaceActions = {
  onSelectFace: (face: Face) => void
  onToggleFace: (id: string, range?: boolean) => void
}

export function useFacePress(face: Face, { onSelectFace, onToggleFace }: FaceActions) {
  const timer = useRef<number | undefined>(undefined)
  const held = useRef(false)
  const cancel = () => window.clearTimeout(timer.current)
  useEffect(() => cancel, [])
  return {
    onPointerDown(event: PointerEvent) {
      cancel()
      held.current = false
      if (event.pointerType !== 'touch') return
      timer.current = window.setTimeout(() => {
        held.current = true
        onToggleFace(face.id)
      }, LONG_PRESS_MS)
    },
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onPointerUp: cancel,
    onClick(event: MouseEvent) {
      if (held.current && event.detail) return
      if (event.shiftKey || event.ctrlKey || event.metaKey) onToggleFace(face.id, event.shiftKey)
      else onSelectFace(face)
    },
  }
}
