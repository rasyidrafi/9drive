import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { Check, Monitor, MoveHorizontal, MoveVertical, RotateCcw, Smartphone } from 'lucide-react'
import { Button } from '@/components/ui/button'
import './thumbnail-editor.css'

type ThumbnailEditorProps = {
  src: string
  initialX: number
  initialY: number
  timestampMs?: number
  onCancel: () => void
  onSave: (x: number, y: number) => Promise<void>
}

type Position = { x: number; y: number }
type ImageSize = { src: string; width: number; height: number }
type Drag = { pointerId: number; offsetX: number; offsetY: number }

const previews = [
  { id: 'desktop', label: 'Desktop', ratio: 1.62, Icon: Monitor },
  { id: 'mobile', label: 'Mobile', ratio: 1.43, Icon: Smartphone },
] as const

function clamp(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5
}

function formatFrameTime(timestampMs: number) {
  const ms = Math.max(0, Math.round(timestampMs))
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  const seconds = Math.floor(ms / 1000) % 60
  const fraction = ms % 1000
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(seconds).padStart(2, '0')}.${String(fraction).padStart(3, '0')}`
}

/** A native, nested modal so it also appears above a fullscreen media viewer. */
export function ThumbnailEditor({ src, initialX, initialY, timestampMs, onCancel, onSave }: ThumbnailEditorProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const art = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const savingRef = useRef(false)
  const mounted = useRef(false)
  const source = useRef({ src, timestampMs })
  const titleId = useId()
  const instructionsId = useId()
  const positionId = useId()
  const [position, setPosition] = useState<Position>(() => ({ x: clamp(initialX), y: clamp(initialY) }))
  const [image, setImage] = useState<ImageSize | null>(null)
  const [imageFailed, setImageFailed] = useState(false)
  const [preview, setPreview] = useState<'desktop' | 'mobile'>('desktop')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  useLayoutEffect(() => {
    const element = dialog.current!
    mounted.current = true
    element.showModal()
    return () => {
      mounted.current = false
      element.close()
    }
  }, [])

  // A new source/frame starts a new edit; ordinary parent rerenders do not
  // overwrite a position the user is adjusting.
  useLayoutEffect(() => {
    if (source.current.src === src && Object.is(source.current.timestampMs, timestampMs)) return
    source.current = { src, timestampMs }
    drag.current = null
    setPosition({ x: clamp(initialX), y: clamp(initialY) })
    setImageFailed(false)
    setSaveError('')
  }, [src, timestampMs, initialX, initialY])

  const size = image?.src === src ? image : null
  const ratio = previews.find(item => item.id === preview)!.ratio
  const imageRatio = size ? size.width / size.height : 1
  // The visible part of an object-fit: cover image, in source-image units.
  const frameWidth = size ? Math.min(1, ratio / imageRatio) : 1
  const frameHeight = size ? Math.min(1, imageRatio / ratio) : 1
  const travelX = 1 - frameWidth
  const travelY = 1 - frameHeight
  const canMoveX = travelX > 0.000001
  const canMoveY = travelY > 0.000001
  const adjustable = canMoveX || canMoveY
  const left = position.x * travelX
  const top = position.y * travelY
  const objectPosition = `${position.x * 100}% ${position.y * 100}%`
  const direction = canMoveX ? 'left or right' : 'up or down'

  function movePointer(event: PointerEvent<HTMLDivElement>, active: Drag) {
    if (savingRef.current) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const x = (event.clientX - rect.left) / rect.width
    const y = (event.clientY - rect.top) / rect.height
    setPosition(current => ({
      x: canMoveX ? clamp((x - active.offsetX) / travelX) : current.x,
      y: canMoveY ? clamp((y - active.offsetY) / travelY) : current.y,
    }))
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!size || !adjustable || savingRef.current || drag.current || event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    const x = (event.clientX - rect.left) / rect.width
    const y = (event.clientY - rect.top) / rect.height
    const inside = x >= left && x <= left + frameWidth && y >= top && y <= top + frameHeight
    const active = {
      pointerId: event.pointerId,
      offsetX: inside ? x - left : frameWidth / 2,
      offsetY: inside ? y - top : frameHeight / 2,
    }
    drag.current = active
    event.currentTarget.setPointerCapture(event.pointerId)
    movePointer(event, active)
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (!size || !adjustable || savingRef.current || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Home' || event.key === 'End') {
      const value = event.key === 'End' ? 1 : 0
      event.preventDefault()
      setPosition(current => ({ x: canMoveX ? value : current.x, y: canMoveY ? 1 - value : current.y }))
      return
    }
    const step = event.shiftKey || event.key === 'PageUp' || event.key === 'PageDown' ? 0.1 : 0.01
    // Follow slider key conventions while keeping Up visually upward.
    const increase = event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'PageUp'
    if (!increase && event.key !== 'ArrowLeft' && event.key !== 'ArrowDown' && event.key !== 'PageDown') return
    event.preventDefault()
    setPosition(current => ({
      x: canMoveX ? clamp(current.x + (increase ? step : -step)) : current.x,
      y: canMoveY ? clamp(current.y + (increase ? -step : step)) : current.y,
    }))
  }

  async function save() {
    if (savingRef.current || !size || imageFailed) return
    savingRef.current = true
    const activePointer = drag.current?.pointerId
    drag.current = null
    if (activePointer !== undefined && art.current?.hasPointerCapture(activePointer)) art.current.releasePointerCapture(activePointer)
    setSaving(true)
    setSaveError('')
    const submittedSource = source.current
    try {
      await onSave(clamp(position.x), clamp(position.y))
    } catch (error) {
      if (mounted.current && source.current === submittedSource) {
        setSaveError(error instanceof Error && error.message ? error.message : 'Could not save position. Try again.')
      }
    } finally {
      savingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const artStyle = {
    aspectRatio: size ? `${size.width} / ${size.height}` : '1.62 / 1',
    '--thumbnail-editor-height-width': size ? `${imageRatio * 55}dvh` : '240px',
  } as CSSProperties

  return (
    <dialog
      ref={dialog}
      className="thumbnail-editor"
      aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!savingRef.current) onCancel() }}
      onKeyDown={event => event.stopPropagation()}
    >
      <div className="thumbnail-editor-stage">
        <div className="thumbnail-editor-workspace">
          <div
            ref={art}
            className="thumbnail-editor-art"
            style={artStyle}
            role={adjustable ? 'slider' : 'group'}
            aria-label={adjustable ? `${canMoveX ? 'Horizontal' : 'Vertical'} thumbnail crop position` : 'Thumbnail crop frame'}
            aria-describedby={`${instructionsId} ${positionId}`}
            aria-disabled={!size || !adjustable || saving}
            aria-orientation={adjustable ? (canMoveX ? 'horizontal' : 'vertical') : undefined}
            aria-valuemin={adjustable ? 0 : undefined}
            aria-valuemax={adjustable ? 100 : undefined}
            aria-valuenow={adjustable ? Math.round((canMoveX ? position.x : 1 - position.y) * 1000) / 10 : undefined}
            aria-valuetext={adjustable ? `${Math.round((canMoveX ? position.x : position.y) * 100)}% from the ${canMoveX ? 'left' : 'top'}` : undefined}
            tabIndex={size && adjustable && !saving ? 0 : -1}
            onKeyDown={moveWithKeyboard}
            onPointerDown={startDrag}
            onPointerMove={event => { if (drag.current?.pointerId === event.pointerId) movePointer(event, drag.current) }}
            onPointerUp={event => {
              if (drag.current?.pointerId !== event.pointerId) return
              movePointer(event, drag.current)
              drag.current = null
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
            }}
            onPointerCancel={event => { if (drag.current?.pointerId === event.pointerId) drag.current = null }}
            onLostPointerCapture={event => { if (drag.current?.pointerId === event.pointerId) drag.current = null }}
          >
            <img
              key={src}
              src={src}
              alt=""
              draggable={false}
              onLoad={event => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget
                if (width && height) { setImage({ src, width, height }); setImageFailed(false) }
                else { setImage(null); setImageFailed(true) }
              }}
              onError={() => { setImage(null); setImageFailed(true) }}
            />
            {size && !imageFailed && <div className="thumbnail-editor-frame" aria-hidden="true" style={{
              left: `${left * 100}%`, top: `${top * 100}%`, width: `${frameWidth * 100}%`, height: `${frameHeight * 100}%`,
            }}>
              {canMoveX ? <MoveHorizontal size={26} /> : canMoveY ? <MoveVertical size={26} /> : null}
            </div>}
          </div>
          {!size && !imageFailed && <p className="thumbnail-editor-loading" role="status">Loading image…</p>}
          {imageFailed && <p className="thumbnail-editor-loading" role="alert">Could not load the image. Cancel and try again.</p>}
        </div>
        <aside className="thumbnail-editor-aside">
          <h2 id={titleId}>Thumbnail preview</h2>
          <p id={instructionsId} className="thumbnail-editor-hint">
            {adjustable
              ? `Drag the frame ${direction}, or use the arrow keys. Hold Shift for larger steps. Select a preview to match its frame.`
              : size ? 'This image fits the selected preview. Select another preview to adjust its frame.' : 'Select a preview to match its frame.'}
          </p>
          {timestampMs !== undefined && <p className="thumbnail-editor-hint">
            {Number.isFinite(timestampMs) ? `New video frame at ${formatFrameTime(timestampMs)}.` : 'New video frame.'}
          </p>}
          <span id={positionId} className="thumbnail-editor-sr-only" aria-live="polite">
            Horizontal position {Math.round(position.x * 100)}%, vertical position {Math.round(position.y * 100)}%.
          </span>
          <div className="thumbnail-editor-previews">
            {previews.map(({ id, label, ratio: previewRatio, Icon }) => <button
              type="button"
              key={id}
              className="thumbnail-editor-preview"
              aria-pressed={preview === id}
              disabled={saving}
              onClick={() => setPreview(id)}
            >
              <span className="thumbnail-editor-device"><span><Icon size={15} aria-hidden="true" />{label}</span><span>{previewRatio}:1</span></span>
              <img src={src} alt="" draggable={false} style={{ aspectRatio: `${previewRatio} / 1`, objectPosition }} />
            </button>)}
          </div>
        </aside>
      </div>
      {saveError && <p className="thumbnail-editor-error" role="alert">{saveError}</p>}
      <footer className="thumbnail-editor-footer">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setPosition({ x: 0.5, y: 0.5 })}>
          <RotateCcw size={14} aria-hidden="true" /> Reset
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>Cancel</Button>
        <Button type="button" size="sm" disabled={saving || !size || imageFailed} onClick={() => void save()}>
          <Check size={15} aria-hidden="true" /> {saving ? 'Saving…' : 'Save position'}
        </Button>
      </footer>
    </dialog>
  )
}
