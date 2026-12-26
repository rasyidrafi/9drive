import { useState } from 'react'
import { useToast } from '@/components/ui/toast'
import { errorMessage, type GalleryAlbum } from './gallery-actions-model'

export type DialogKind = 'create' | 'rename' | 'deleteAlbum' | 'trash' | null
export type RunGalleryAction = (
  options: { action: string; fallback: string },
  work: () => Promise<string>,
) => Promise<boolean>

export function useActionDialog(currentAlbum: GalleryAlbum | undefined) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { notify, toast } = useToast()
  const [dialog, setDialog] = useState<DialogKind>(null)
  const [albumName, setAlbumName] = useState('')

  const run: RunGalleryAction = async ({ action, fallback }, work) => {
    if (busy !== null) return false
    setBusy(action)
    setError(null)
    try {
      const message = await work()
      notify(message)
      return true
    } catch (actionError) {
      const message = errorMessage(actionError, fallback)
      if (!dialog) notify(message, true)
      else setError(message)
      return false
    } finally {
      setBusy(null)
    }
  }

  function openDialog(kind: Exclude<DialogKind, null>) {
    setError(null)
    if (kind === 'rename') setAlbumName(currentAlbum?.name ?? '')
    if (kind === 'create') setAlbumName('')
    setDialog(kind)
  }

  function closeDialog() {
    if (busy !== null) return
    setDialog(null)
    setError(null)
  }

  return {
    busy,
    error,
    toast,
    dialog,
    setDialog,
    albumName,
    setAlbumName,
    run,
    openDialog,
    closeDialog,
  }
}
