import { apiFetch } from '@/lib/api'
import type { GalleryMutation } from '@/lib/gallery-feed'
import { discardThumbnails } from '@/lib/thumbnail-session'
import { galleryAlbumFilesPath, itemText, type GalleryAlbum } from './gallery-actions-model'
import type { RunGalleryAction } from './gallery-actions-dialog'

type SelectionActionsOptions = {
  fileIds: string[]
  allStarred: boolean
  bulkAlbumId: string
  albumId?: string
  albums: GalleryAlbum[]
  run: RunGalleryAction
  loadAlbums: () => Promise<void>
  onClear: () => void
  onMutation: (change: GalleryMutation) => void
  dismiss: () => void
}

export function createSelectionActions(options: SelectionActionsOptions) {
  return {
    toggleStarred: () => toggleStarred(options),
    changeAlbumFiles: (action: 'add' | 'remove') => changeAlbumFiles(action, options),
    trashSelected: () => trashSelected(options),
  }
}

async function toggleStarred({ fileIds, allStarred, run, onMutation }: SelectionActionsOptions) {
  if (!fileIds.length) return
  const target = !allStarred
  const fallback = target ? 'Could not favorite items.' : 'Could not remove favorites.'
  await run({ action: 'toggle-starred', fallback }, async () => {
    const { count } = await apiFetch<{ count: number }>('/library/stars', {
      method: 'PATCH',
      body: JSON.stringify({ fileIds, starred: target }),
    })
    onMutation({ fileIds, starred: target })
    if (!count) return `No ${itemText(fileIds.length)} changed.`
    return target ? `${itemText(count)} favorited.` : `${itemText(count)} removed from favorites.`
  })
}

async function changeAlbumFiles(
  action: 'add' | 'remove',
  {
    bulkAlbumId: targetId,
    fileIds,
    albums,
    albumId,
    run,
    loadAlbums,
    onMutation,
    onClear,
  }: SelectionActionsOptions,
) {
  if (!targetId || !fileIds.length) return
  const targetName = albums.find((album) => album.id === targetId)?.name ?? 'album'
  const fallback =
    action === 'add' ? 'Could not add items to album.' : 'Could not remove items from album.'
  await run({ action: `${action}-to-album`, fallback }, async () => {
    await apiFetch(galleryAlbumFilesPath(targetId), {
      method: 'PATCH',
      body: JSON.stringify({ fileIds, action }),
    })
    await loadAlbums()
    if (action === 'remove') {
      onMutation({ fileIds, removedFromAlbum: targetId })
      if (targetId === albumId) onClear()
    }
    return action === 'add'
      ? `Added ${itemText(fileIds.length)} to “${targetName}”.`
      : `Removed ${itemText(fileIds.length)} from “${targetName}”.`
  })
}

async function trashSelected({
  fileIds,
  run,
  onClear,
  onMutation,
  loadAlbums,
  dismiss,
}: SelectionActionsOptions) {
  if (!fileIds.length) return
  const ok = await run(
    { action: 'trash', fallback: 'Could not move items to Trash.' },
    async () => {
      await apiFetch('/files/batch', { method: 'DELETE', body: JSON.stringify({ fileIds }) })
      onClear()
      discardThumbnails(fileIds)
      onMutation({ fileIds, trashed: true })
      void loadAlbums()
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('9drive:storage-changed'))
      return `Moved ${itemText(fileIds.length)} to Trash.`
    },
  )
  if (ok) dismiss()
}
