import { useLayoutEffect, useRef, useState, type SetStateAction } from 'react'
import { clamp, type ImageSize, type Position } from './thumbnail-editor-geometry'

type Source = { src?: string; timestampMs?: number }
type InitialEdit = Source & { initialX: number; initialY: number }
type SavePosition = (horizontal: number, vertical: number) => Promise<void>

function createEdit({ src, timestampMs, initialX, initialY }: InitialEdit) {
  return {
    source: { src, timestampMs },
    position: { horizontal: clamp(initialX), vertical: clamp(initialY) },
    imageFailed: false,
    saveError: '',
  }
}

function getSaveError(error: unknown) {
  return error instanceof Error && error.message
    ? error.message
    : 'Could not save position. Try again.'
}

function usePositionSave(source: Source, setSaveError: (error: string) => void) {
  const committedSource = useRef<Source | null>(null)
  const pending = useRef(false)
  const [saving, setSaving] = useState(false)

  useLayoutEffect(() => {
    committedSource.current = source
    return () => {
      committedSource.current = null
    }
  }, [source])

  async function save({
    position,
    onSave,
    endDrag,
  }: {
    position: Position
    onSave: SavePosition
    endDrag: () => void
  }) {
    if (pending.current) return
    pending.current = true
    const submittedSource = committedSource.current
    try {
      endDrag()
      setSaving(true)
      setSaveError('')
      await onSave(clamp(position.horizontal), clamp(position.vertical))
    } catch (error) {
      if (committedSource.current && committedSource.current === submittedSource)
        setSaveError(getSaveError(error))
    } finally {
      pending.current = false
      setSaving(false)
    }
  }

  return { saving, isSaving: () => pending.current, save }
}

export function useThumbnailEdit(initial: InitialEdit) {
  const [storedEdit, setEdit] = useState(() => createEdit(initial))
  const [image, setImage] = useState<ImageSize | null>(null)
  // WHY: Only a new source or frame starts an edit; rerenders must preserve the user’s crop.
  let edit = storedEdit
  if (
    storedEdit.source.src !== initial.src ||
    !Object.is(storedEdit.source.timestampMs, initial.timestampMs)
  ) {
    edit = createEdit(initial)
    setEdit(edit)
  }

  function setPosition(update: SetStateAction<Position>) {
    setEdit((current) => ({
      ...current,
      position: typeof update === 'function' ? update(current.position) : update,
    }))
  }

  function updateImage(next: ImageSize | null) {
    setImage(next)
    setEdit((current) => ({ ...current, imageFailed: next === null }))
  }

  const saveState = usePositionSave(edit.source, (saveError) =>
    setEdit((current) => ({ ...current, saveError })),
  )
  const size = image?.src === initial.src ? image : null
  return { ...edit, ...saveState, size, setPosition, updateImage }
}
