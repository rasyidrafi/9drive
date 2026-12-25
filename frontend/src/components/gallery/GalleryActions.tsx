import { discardThumbnails } from '@/lib/thumbnail-session'
import { AlbumLoading } from './GalleryLoading'
import { useToast } from '@/components/ui/toast'
import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { useLayoutCount } from '@/components/ui/skeleton'
import { FolderMinus, FolderPlus, Images, Pencil, Plus, RotateCw, Star, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiFetch } from '@/lib/api'
import type { GalleryMutation } from '@/lib/gallery-feed'
import type { GalleryFile } from '@/lib/gallery'
import { AlbumCover } from './AlbumCover'
import './gallery-actions.css'

export type GalleryAlbum = {
  coverFileId: string | null
  coverThumbnailVersion: string | null
  /** Normalized focal point of the cover file; older payloads omit it. */
  coverThumbnailPositionX?: number | null
  coverThumbnailPositionY?: number | null
  id: string
  name: string
  count: number
}

/** Selected files may carry the server `starred` flag; older payloads omit it. */
export type GalleryActionsSelectedFile = GalleryFile & { starred?: boolean }

export type GalleryActionsProps = {
  children: ReactNode
  selected: GalleryFile[]
  albumId?: string
  onAlbumChange: (id?: string) => void
  onClear: () => void
  onRefresh: () => void
  onMutation: (change: GalleryMutation) => void
}

/** The library and batch endpoints accept at most 100 file ids per request. */
export const MAX_GALLERY_ACTION_SELECTION = 100

export function galleryActionFileIds(selected: readonly GalleryFile[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const file of selected) {
    if (!file?.id || seen.has(file.id)) continue
    seen.add(file.id)
    ids.push(file.id)
    if (ids.length >= MAX_GALLERY_ACTION_SELECTION) break
  }
  return ids
}

/** Mixed or unstarred selections become fully favorited; a fully starred one is cleared. */
export function nextStarredValue(selected: readonly GalleryActionsSelectedFile[]): boolean {
  return !(selected.length > 0 && selected.every((file) => file.starred === true))
}

export function normalizeAlbumName(name: string): string {
  return name.trim()
}

export function galleryAlbumPath(albumId: string): string {
  return `/library/albums/${encodeURIComponent(albumId)}`
}

export function galleryAlbumFilesPath(albumId: string): string {
  return `${galleryAlbumPath(albumId)}/files`
}

export function galleryAlbumLabel(album: GalleryAlbum): string {
  return `${album.name} (${album.count})`
}

type DialogKind = 'create' | 'rename' | 'deleteAlbum' | 'trash' | null

const itemText = (count: number) => (count === 1 ? '1 item' : `${count} items`)

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function GalleryActions({ children, selected, albumId, onAlbumChange, onClear, onRefresh, onMutation }: GalleryActionsProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [albums, setAlbums] = useState<GalleryAlbum[]>([])
  const [albumsLoading, setAlbumsLoading] = useState(true)
  const [albumsError, setAlbumsError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { notify, toast } = useToast()
  const [dialog, setDialog] = useState<DialogKind>(null)
  const albumSlots = useLayoutCount('albums', albumsLoading || albumsError ? undefined : albums.length, 1)
  const [albumName, setAlbumName] = useState('')
  const [bulkAlbumId, setBulkAlbumId] = useState('')

  const fileIds = galleryActionFileIds(selected)
  const selectionCount = new Set(selected.map((file) => file?.id).filter(Boolean)).size
  const overflow = selectionCount > MAX_GALLERY_ACTION_SELECTION
  const allStarred = selected.length > 0 && selected.every((file) => (file as GalleryActionsSelectedFile).starred === true)
  const starTarget = nextStarredValue(selected as GalleryActionsSelectedFile[])
  const currentAlbum = albums.find((album) => album.id === albumId)

  const loadAlbums = useCallback(async (signal?: AbortSignal) => {
    setAlbumsLoading(true)
    try {
      const { albums: loaded } = await apiFetch<{ albums: GalleryAlbum[] }>('/library/albums', { signal })
      if (signal?.aborted) return
      setAlbums(Array.isArray(loaded) ? loaded : [])
      setAlbumsError(null)
    } catch (loadError) {
      if (signal?.aborted) return
      setAlbumsError(errorMessage(loadError, 'Could not load albums.'))
    } finally {
      if (!signal?.aborted) setAlbumsLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadAlbums(controller.signal)
    return () => controller.abort()
  }, [loadAlbums])

  async function run(action: string, work: () => Promise<string>, fallback: string): Promise<boolean> {
    if (busy) return false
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
    if (busy) return
    setDialog(null)
    setError(null)
  }

  async function createAlbum(event: FormEvent) {
    event.preventDefault()
    const name = normalizeAlbumName(albumName)
    if (!name || busy) return
    const ok = await run('create-album', async () => {
      const { album } = await apiFetch<{ album: GalleryAlbum }>('/library/albums', {
        method: 'POST',
        body: JSON.stringify({ name }),
      })
      setAlbums((previous) => [...previous.filter((item) => item.id !== album.id), album])
      if (!fileIds.length) return `Created album “${album.name}”.`
      await apiFetch(galleryAlbumFilesPath(album.id), {
        method: 'PATCH',
        body: JSON.stringify({ fileIds, action: 'add' }),
      })
      await loadAlbums()
      return `Created album “${album.name}” and added ${itemText(fileIds.length)}.`
    }, 'Could not create album.')
    if (ok) setDialog(null)
  }

  async function renameAlbum(event: FormEvent) {
    event.preventDefault()
    const name = normalizeAlbumName(albumName)
    if (!name || !albumId || busy) return
    const ok = await run('rename-album', async () => {
      const { album } = await apiFetch<{ album: GalleryAlbum }>(galleryAlbumPath(albumId), {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      })
      setAlbums((previous) => previous.map((item) => (item.id === album.id ? album : item)))
      return `Renamed album to “${album.name}”.`
    }, 'Could not rename album.')
    if (ok) setDialog(null)
  }

  async function deleteAlbum() {
    if (!albumId || busy) return
    const targetId = albumId
    const targetName = currentAlbum?.name ?? 'album'
    const ok = await run('delete-album', async () => {
      await apiFetch<{ ok: true }>(galleryAlbumPath(targetId), { method: 'DELETE' })
      setAlbums((previous) => previous.filter((item) => item.id !== targetId))
      onAlbumChange(undefined)
      setBulkAlbumId((previous) => (previous === targetId ? '' : previous))
      onRefresh()
      return `Deleted album “${targetName}”. Photos and videos remain in your library.`
    }, 'Could not delete album.')
    if (ok) setDialog(null)
  }

  async function toggleStarred() {
    if (!fileIds.length || busy) return
    const target = starTarget
    await run('toggle-starred', async () => {
      const { count } = await apiFetch<{ count: number }>('/library/stars', {
        method: 'PATCH',
        body: JSON.stringify({ fileIds, starred: target }),
      })
      onMutation({ fileIds, starred: target })
      if (!count) return `No ${itemText(fileIds.length)} changed.`
      return target ? `${itemText(count)} favorited.` : `${itemText(count)} removed from favorites.`
    }, target ? 'Could not favorite items.' : 'Could not remove favorites.')
  }

  async function changeAlbumFiles(action: 'add' | 'remove') {
    if (!bulkAlbumId || !fileIds.length || busy) return
    const targetId = bulkAlbumId
    const targetName = albums.find((album) => album.id === targetId)?.name ?? 'album'
    await run(`${action}-to-album`, async () => {
      await apiFetch(galleryAlbumFilesPath(targetId), {
        method: 'PATCH',
        body: JSON.stringify({ fileIds, action }),
      })
      await loadAlbums()
      if (action === 'remove') onMutation({ fileIds, removedFromAlbum: targetId })
      if (action === 'remove' && targetId === albumId) onClear()
      return action === 'add'
        ? `Added ${itemText(fileIds.length)} to “${targetName}”.`
        : `Removed ${itemText(fileIds.length)} from “${targetName}”.`
    }, action === 'add' ? 'Could not add items to album.' : 'Could not remove items from album.')
  }

  async function trashSelected() {
    if (!fileIds.length || busy) return
    const ok = await run('trash', async () => {
      await apiFetch('/files/batch', { method: 'DELETE', body: JSON.stringify({ fileIds }) })
      onClear()
      discardThumbnails(fileIds)
      onMutation({ fileIds, trashed: true })
      void loadAlbums()
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('9drive:storage-changed'))
      return `Moved ${itemText(fileIds.length)} to Trash.`
    }, 'Could not move items to Trash.')
    if (ok) setDialog(null)
  }

  function changeFilter(value: string) {
    onAlbumChange(value || undefined)
    setBulkAlbumId(value)
  }

  const submitting = dialog === 'create' ? busy === 'create-album' : dialog === 'rename' ? busy === 'rename-album' : false
  const alert = error ? <p className="gallery-actions-error" role="alert">{error}</p> : null

  return (
    <div className="gallery-workspace">
      <aside className="gallery-albums" aria-label="Albums" aria-busy={albumsLoading || undefined}>
        <div className="album-list" role="group" aria-label="Filter by album">
          <button type="button" aria-pressed={!albumId} disabled={!!busy} onClick={() => changeFilter('')}>
            <Images size={19} aria-hidden="true" />All albums
          </button>
          {albumsLoading && !albums.length && albumSlots > 0 && <AlbumLoading count={albumSlots} />}
          {albums.map(album => (
            <button type="button" key={album.id} aria-pressed={album.id === albumId} disabled={!!busy}
              title={galleryAlbumLabel(album)} onClick={() => changeFilter(album.id)}>
              <AlbumCover album={album} />
              <span className="truncate">{album.name}</span><small>{album.count}</small>
            </button>
          ))}
        </div>
        <button className="album-new" type="button" disabled={!!busy} onClick={() => openDialog('create')}>
          <Plus size={17} aria-hidden="true" />New album
        </button>
        {albumId && <div className="album-manage">
          <button type="button" disabled={!!busy} onClick={() => openDialog('rename')}>
            <Pencil size={15} aria-hidden="true" />Rename album
          </button>
          <button type="button" disabled={!!busy} onClick={() => openDialog('deleteAlbum')}>
            <Trash2 size={15} aria-hidden="true" />Delete album
          </button>
        </div>}
        {albumsError && <div role="alert" className="gallery-actions-hint">{albumsError}
          <button type="button" disabled={!!busy || albumsLoading} onClick={() => void loadAlbums()}>
            <RotateCw size={14} aria-hidden="true" />Retry
          </button>
        </div>}
      </aside>
      <div className="gallery-content">
        {selected.length > 0 && (
          <div className="gallery-actions-group" role="group" aria-label="Actions for selected items">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={allStarred}
              title={allStarred ? 'Remove favorites from all selected items' : 'Favorite all selected items'}
              disabled={!fileIds.length || busy !== null}
              onClick={() => void toggleStarred()}
            >
              <Star size={15} aria-hidden="true" fill={allStarred ? 'currentColor' : 'none'} />
              {allStarred ? 'Unfavorite' : 'Favorite'}
            </Button>

            <label className="gallery-actions-sr" htmlFor={`${uid}-bulk-album`}>Album for selected items</label>
            <select
              id={`${uid}-bulk-album`}
              className="gallery-actions-select"
              aria-label="Album for selected items"
              disabled={!fileIds.length || busy !== null}
              value={bulkAlbumId}
              onChange={(event) => setBulkAlbumId(event.target.value)}
            >
              <option value="" disabled>Choose album</option>
              {albums.map((album) => (
                <option key={album.id} value={album.id}>{galleryAlbumLabel(album)}</option>
              ))}
            </select>
            <Button type="button" variant="outline" size="sm" disabled={!bulkAlbumId || busy !== null} onClick={() => void changeAlbumFiles('add')}>
              <FolderPlus size={15} aria-hidden="true" />{busy === 'add-to-album' ? 'Adding…' : 'Add to album'}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={!bulkAlbumId || busy !== null} onClick={() => void changeAlbumFiles('remove')}>
              <FolderMinus size={15} aria-hidden="true" />{busy === 'remove-to-album' ? 'Removing…' : 'Remove from album'}
            </Button>
            <Button type="button" variant="danger" size="sm" disabled={!fileIds.length || busy !== null} onClick={() => openDialog('trash')}>
              <Trash2 size={15} aria-hidden="true" />Move to trash
            </Button>
            {overflow && (
              <span className="gallery-actions-hint" role="status">
                Only the first {MAX_GALLERY_ACTION_SELECTION} selected items will be changed.
              </span>
            )}
          </div>
        )}
        {children}
      </div>
      {toast}

      <Dialog open={dialog === 'create'} title="New album" description={fileIds.length ? `Selected ${itemText(fileIds.length)} will be added to the new album.` : 'Group photos and videos in an album. Originals stay in your library.'} onClose={closeDialog}>
        <form className="gallery-actions-form" onSubmit={(event) => void createAlbum(event)}>
          <label className="gallery-actions-field" htmlFor={`${uid}-new-album-name`}>
            Album name
            <Input id={`${uid}-new-album-name`} value={albumName} onChange={(event) => setAlbumName(event.target.value)} placeholder="Beach trip" maxLength={255} required autoFocus />
          </label>
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="submit" disabled={!normalizeAlbumName(albumName) || busy !== null}>{busy === 'create-album' ? 'Creating…' : 'Create album'}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={dialog === 'rename'} title="Rename album" description={currentAlbum ? `Rename “${currentAlbum.name}”.` : 'Rename the selected album.'} onClose={closeDialog}>
        <form className="gallery-actions-form" onSubmit={(event) => void renameAlbum(event)}>
          <label className="gallery-actions-field" htmlFor={`${uid}-rename-album-name`}>
            Album name
            <Input id={`${uid}-rename-album-name`} value={albumName} onChange={(event) => setAlbumName(event.target.value)} maxLength={255} required data-rename="name" />
          </label>
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="submit" disabled={!normalizeAlbumName(albumName) || busy !== null}>{busy === 'rename-album' ? 'Saving…' : 'Save name'}</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={dialog === 'deleteAlbum'} title="Delete album" description={`Delete album “${currentAlbum?.name ?? 'this album'}”? Photos and videos stay in your library; only the album is removed.`} onClose={closeDialog}>
        <div className="gallery-actions-form">
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="button" variant="danger" onClick={() => void deleteAlbum()} disabled={busy !== null}>{busy === 'delete-album' ? 'Deleting…' : 'Delete album'}</Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={dialog === 'trash'} title="Move to trash" description={`Move ${itemText(fileIds.length)} to Trash? You can restore them from Trash.`} onClose={closeDialog}>
        <div className="gallery-actions-form">
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="button" variant="danger" onClick={() => void trashSelected()} disabled={!fileIds.length || busy !== null}>{busy === 'trash' ? 'Moving…' : 'Move to trash'}</Button>
          </div>
        </div>
      </Dialog>

      {submitting && <span className="gallery-actions-sr" role="status">Saving…</span>}
    </div>
  )
}
