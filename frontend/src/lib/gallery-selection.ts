import type { GalleryFile } from './gallery'

export const GALLERY_SELECTION_LIMIT = 100

export function toggleGallerySelection(
  selected: ReadonlySet<string>,
  { id, limit = GALLERY_SELECTION_LIMIT }: { id: string; limit?: number },
): Set<string> {
  const next = new Set(selected)
  if (next.delete(id)) return next
  if (next.size < limit) next.add(id)
  return next
}

export function selectGalleryRange(
  files: readonly Pick<GalleryFile, 'id'>[],
  {
    selected,
    anchorId,
    targetId,
    limit = GALLERY_SELECTION_LIMIT,
  }: {
    selected: ReadonlySet<string>
    anchorId: string
    targetId: string
    limit?: number
  },
): Set<string> {
  const next = new Set(selected)
  const anchor = files.findIndex((file) => file.id === anchorId)
  const target = files.findIndex((file) => file.id === targetId)
  if (anchor < 0 || target < 0) return next
  const [from, to] = anchor <= target ? [anchor, target] : [target, anchor]
  for (let index = from; index <= to; index++) {
    if (next.size >= limit) break
    const file = files.at(index)
    if (file) next.add(file.id)
  }
  return next
}

export function pruneGallerySelection(
  selected: ReadonlySet<string>,
  files: readonly Pick<GalleryFile, 'id'>[],
): Set<string> {
  const loaded = new Set(files.map((file) => file.id))
  return new Set([...selected].filter((id) => loaded.has(id)))
}

export function selectedGalleryFiles<T extends Pick<GalleryFile, 'id'>>(
  files: readonly T[],
  selected: ReadonlySet<string>,
): T[] {
  return files.filter((file) => selected.has(file.id))
}
