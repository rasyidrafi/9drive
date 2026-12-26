import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import type { RunGalleryAction } from './gallery-actions-dialog'
import {
  errorMessage,
  galleryAlbumFilesPath,
  galleryAlbumPath,
  hasAlbumId,
  itemText,
  normalizeAlbumName,
  type GalleryAlbum,
} from './gallery-actions-model'

export function useAlbums() {
  const [albums, setAlbums] = useState<GalleryAlbum[]>([])
  const [loadStatus, setLoadStatus] = useState<{ loading: boolean; error: string | null }>({
    loading: true,
    error: null,
  })
  const activeLoad = useRef<AbortController | null>(null)

  const loadAlbums = useCallback(async () => {
    activeLoad.current?.abort()
    const controller = new AbortController()
    activeLoad.current = controller
    const { signal } = controller
    setLoadStatus((previous) => ({ ...previous, loading: true }))
    let error: string | null = null
    try {
      const { albums: loaded } = await apiFetch<{ albums: GalleryAlbum[] }>('/library/albums', {
        signal,
      })
      if (signal.aborted) return
      setAlbums(Array.isArray(loaded) ? loaded : [])
    } catch (loadError) {
      if (signal.aborted) return
      error = errorMessage(loadError, 'Could not load albums.')
    } finally {
      if (activeLoad.current === controller) {
        activeLoad.current = null
        setLoadStatus({ loading: false, error })
      }
    }
  }, [])

  useEffect(() => {
    void loadAlbums()
    return () => {
      activeLoad.current?.abort()
      activeLoad.current = null
    }
  }, [loadAlbums])

  return {
    albums,
    setAlbums,
    albumsLoading: loadStatus.loading,
    albumsError: loadStatus.error,
    loadAlbums,
  }
}

type AlbumActionsOptions = Pick<ReturnType<typeof useAlbums>, 'setAlbums' | 'loadAlbums'> & {
  albumId?: string
  albumName: string
  currentAlbum?: GalleryAlbum
  fileIds: string[]
  run: RunGalleryAction
  dismiss: () => void
  onDelete: (id: string) => void
}

export function createAlbumActions(options: AlbumActionsOptions) {
  return {
    createAlbum: (event: FormEvent) => createAlbum(event, options),
    renameAlbum: (event: FormEvent) => renameAlbum(event, options),
    deleteAlbum: () => deleteAlbum(options),
  }
}

async function createAlbum(
  event: FormEvent,
  { albumName, fileIds, setAlbums, loadAlbums, run, dismiss }: AlbumActionsOptions,
) {
  event.preventDefault()
  const name = normalizeAlbumName(albumName)
  if (!name) return
  const ok = await run(
    { action: 'create-album', fallback: 'Could not create album.' },
    async () => {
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
    },
  )
  if (ok) dismiss()
}

async function renameAlbum(
  event: FormEvent,
  { albumName, albumId, setAlbums, run, dismiss }: AlbumActionsOptions,
) {
  event.preventDefault()
  const name = normalizeAlbumName(albumName)
  if (!name || !hasAlbumId(albumId)) return
  const ok = await run(
    { action: 'rename-album', fallback: 'Could not rename album.' },
    async () => {
      const { album } = await apiFetch<{ album: GalleryAlbum }>(galleryAlbumPath(albumId), {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      })
      setAlbums((previous) => previous.map((item) => (item.id === album.id ? album : item)))
      return `Renamed album to “${album.name}”.`
    },
  )
  if (ok) dismiss()
}

async function deleteAlbum({
  albumId,
  currentAlbum,
  setAlbums,
  onDelete,
  run,
  dismiss,
}: AlbumActionsOptions) {
  if (!hasAlbumId(albumId)) return
  const targetName = currentAlbum?.name ?? 'album'
  const ok = await run(
    { action: 'delete-album', fallback: 'Could not delete album.' },
    async () => {
      await apiFetch<{ ok: true }>(galleryAlbumPath(albumId), { method: 'DELETE' })
      setAlbums((previous) => previous.filter((item) => item.id !== albumId))
      onDelete(albumId)
      return `Deleted album “${targetName}”. Photos and videos remain in your library.`
    },
  )
  if (ok) dismiss()
}
