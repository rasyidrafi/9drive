import { useId, useState, type ReactNode } from 'react'
import { CENTER_POSITION, getCropGeometry, type Preview } from './thumbnail-editor-geometry'
import { useCropInteraction } from './thumbnail-editor-interaction'
import { ThumbnailEditorPanel } from './thumbnail-editor-panel'
import { useThumbnailEdit } from './thumbnail-editor-state'
import { ThumbnailEditorWorkspace } from './thumbnail-editor-workspace'
import './thumbnail-editor.css'

type ThumbnailEditorProps = {
  src?: string
  message?: ReactNode
  initialX: number
  initialY: number
  timestampMs?: number
  onCancel: () => void
  onSave: (x: number, y: number) => Promise<void>
}

export function ThumbnailEditor({ src, message, initialX, initialY, timestampMs, onCancel, onSave }: ThumbnailEditorProps) {
  const ids = { title: useId(), instructions: useId(), position: useId() }
  const [preview, setPreview] = useState<Preview>('desktop')
  const edit = useThumbnailEdit({ src, timestampMs, initialX, initialY })
  const { source, size, position, setPosition, isSaving, saving, imageFailed, updateImage, saveError } = edit
  const geometry = getCropGeometry(size, preview)
  const { artBindings, endDrag } = useCropInteraction({ source, geometry, position, setPosition, isSaving })

  function handleSave() {
    if (!size || imageFailed) return
    void edit.save({ position, onSave, endDrag })
  }

  return (
    <div className="thumbnail-editor" role="group" aria-labelledby={ids.title} onKeyDown={event => event.stopPropagation()}>
      {src !== undefined && src !== '' && !Boolean(message) ? <ThumbnailEditorWorkspace
        src={src}
        size={size}
        imageFailed={imageFailed}
        saving={saving}
        description={`${ids.instructions} ${ids.position}`}
        geometry={geometry}
        position={position}
        artBindings={artBindings}
        updateImage={updateImage}
      /> : null}
      <ThumbnailEditorPanel
        {...{ ids, message, src, timestampMs, imageFailed, saveError, saving, position, geometry, preview, onCancel }}
        hasSize={size !== null}
        onPreview={setPreview}
        onSave={handleSave}
        onReset={() => setPosition(CENTER_POSITION)}
      />
    </div>
  )
}
