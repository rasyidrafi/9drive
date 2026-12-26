import type { ReactNode } from 'react'
import { Check, RotateCcw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { percent, previews, type CropGeometry, type Position, type Preview } from './thumbnail-editor-geometry'

type PanelProps = {
  ids: { title: string; instructions: string; position: string }
  message?: ReactNode
  src?: string
  timestampMs?: number
  hasSize: boolean
  imageFailed: boolean
  saveError: string
  saving: boolean
  position: Position
  geometry: CropGeometry
  preview: Preview
  onPreview: (preview: Preview) => void
  onCancel: () => void
  onSave: () => void
  onReset: () => void
}

const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = MS_PER_SECOND * SECONDS_PER_MINUTE
const MS_PER_HOUR = MS_PER_MINUTE * MINUTES_PER_HOUR
const CLOCK_DIGITS = 2
const MILLISECOND_DIGITS = 3

function formatFrameTime(timestampMs: number) {
  const ms = Math.max(0, Math.round(timestampMs))
  const hours = Math.floor(ms / MS_PER_HOUR)
  const minutes = Math.floor(ms / MS_PER_MINUTE) % MINUTES_PER_HOUR
  const seconds = Math.floor(ms / MS_PER_SECOND) % SECONDS_PER_MINUTE
  const fraction = ms % MS_PER_SECOND
  const clock = hours ? `${hours}:${String(minutes).padStart(CLOCK_DIGITS, '0')}` : minutes
  return `${clock}:${String(seconds).padStart(CLOCK_DIGITS, '0')}.${String(fraction).padStart(MILLISECOND_DIGITS, '0')}`
}

function cropHint({ geometry, hasSize }: Pick<PanelProps, 'geometry' | 'hasSize'>) {
  if (geometry.adjustable) {
    const direction = geometry.canMoveX ? 'left or right' : 'up or down'
    return `Drag the frame ${direction}, or use the arrow keys. Hold Shift for larger steps. Select a preview to match its frame.`
  }
  return hasSize
    ? 'This image fits the selected preview. Select another preview to adjust its frame.'
    : 'Select a preview to match its frame.'
}

function PreviewButtons({ src, position, hasSize, saving, preview, onPreview }: Pick<PanelProps, 'src' | 'position' | 'hasSize' | 'saving' | 'preview' | 'onPreview'>) {
  const objectPosition = `${percent(position.horizontal)}% ${percent(position.vertical)}%`
  return <div className="thumbnail-editor-previews">
    {previews.map(({ id, label, ratio, Icon }) => {
      const aspectRatio = `${ratio} / 1`
      return <button
        type="button"
        key={id}
        className="thumbnail-editor-preview"
        aria-pressed={preview === id}
        disabled={saving || !hasSize}
        onClick={() => onPreview(id)}
      >
        <span className="thumbnail-editor-device"><span><Icon size={15} aria-hidden="true" />{label}</span><span>{ratio}:1</span></span>
        {hasSize ? <img src={src} alt="" draggable={false} style={{ aspectRatio, objectPosition }} />
          : <span aria-hidden="true" className="skeleton-bone" style={{ aspectRatio }} />}
      </button>
    })}
  </div>
}

function EditorActions({ hasSize, saving, imageFailed, onReset, onCancel, onSave }: Pick<PanelProps, 'hasSize' | 'saving' | 'imageFailed' | 'onReset' | 'onCancel' | 'onSave'>) {
  return <footer className="thumbnail-editor-footer">
    <Button type="button" variant="ghost" size="sm" disabled={saving || !hasSize} onClick={onReset}>
      <RotateCcw size={14} aria-hidden="true" /> Reset
    </Button>
    <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>Cancel</Button>
    <Button type="button" size="sm" disabled={saving || !hasSize || imageFailed} onClick={onSave}>
      <Check size={15} aria-hidden="true" /> {saving ? 'Saving…' : 'Save position'}
    </Button>
  </footer>
}

function EditorDetails(props: PanelProps) {
  const { ids, message, hasSize, imageFailed, timestampMs, position, saveError } = props
  const loading = !Boolean(message) && !hasSize && !imageFailed
  return <>
    {loading && <div role="status" className="thumbnail-editor-skeleton">
      <span className="sr-only">Loading thumbnail preview…</span>
      <span className="skeleton-bone h-3" />
      <span className="skeleton-bone h-3 w-3/4" />
    </div>}
    {imageFailed && <p className="text-sm text-danger" role="alert">Could not load the image. Cancel and try again.</p>}
    <p hidden={!hasSize} id={ids.instructions} className="thumbnail-editor-hint">{cropHint(props)}</p>
    {timestampMs !== undefined && <p className="thumbnail-editor-hint">
      {Number.isFinite(timestampMs) ? `New video frame at ${formatFrameTime(timestampMs)}.` : 'New video frame.'}
    </p>}
    <span id={ids.position} className="thumbnail-editor-sr-only" aria-live="polite">
      Horizontal position {Math.round(percent(position.horizontal))}%, vertical position {Math.round(percent(position.vertical))}%.
    </span>
    <PreviewButtons {...props} />
    {saveError && <p className="thumbnail-editor-error" role="alert">{saveError}</p>}
    <EditorActions {...props} />
  </>
}

export function ThumbnailEditorPanel(props: PanelProps) {
  const { ids, message, saving, onCancel } = props
  return <aside className="media-details thumbnail-editor-aside bg-surface text-ink" aria-labelledby={ids.title}>
    <div className="thumbnail-editor-heading">
      <h2 id={ids.title}>Thumbnail preview</h2>
      <button type="button" className="rounded-md p-2 hover:bg-inset" aria-label="Close thumbnail editor" disabled={saving} onClick={onCancel}><X size={17} /></button>
    </div>
    {message ?? <EditorDetails {...props} />}
  </aside>
}
