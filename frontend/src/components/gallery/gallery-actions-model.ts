import type { GalleryFile } from '@/lib/gallery'

export const itemText = (count: number) => (count === 1 ? '1 item' : `${count} items`)

export function hasAlbumId(albumId: string | undefined): albumId is string {
  return albumId !== undefined && albumId !== ''
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export type GalleryAlbum = {
  coverFileId: string | null
  coverThumbnailVersion: string | null
  coverThumbnailPositionX?: number | null
  coverThumbnailPositionY?: number | null
  id: string
  name: string
  count: number
}

// WHY: The library and batch endpoints accept at most 100 file IDs per request.
export const MAX_GALLERY_ACTION_SELECTION = 100

export function galleryActionFileIds(
  selected: readonly (GalleryFile | null | undefined)[],
): string[] {
  return describeSelection(selected).fileIds
}

export function nextStarredValue(selected: readonly GalleryFile[]): boolean {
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

export function describeSelection(selected: readonly (GalleryFile | null | undefined)[]) {
  const ids = new Set<string>()
  const fileIds: string[] = []
  let allStarred = selected.length > 0
  for (const file of selected) {
    if (file?.starred !== true) allStarred = false
    if (!file || file.id === '' || ids.has(file.id)) continue
    ids.add(file.id)
    if (fileIds.length < MAX_GALLERY_ACTION_SELECTION) fileIds.push(file.id)
  }
  return { fileIds, overflow: ids.size > MAX_GALLERY_ACTION_SELECTION, allStarred }
}
