export type GalleryFile = { id: string; name: string; mimeType: string; createdAt: string }
export type GalleryFilter = 'All' | 'Photos' | 'Videos'

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' })

// Dates are local calendar days of addition to Drive, not capture dates.
export function indexGallery(files: GalleryFile[]) {
  const days = new Map<string, string>()
  return files.filter(file => /^(image|video)\//i.test(file.mimeType)).map(file => {
    const date = new Date(file.createdAt)
    const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
    const label = days.get(day) ?? dayFormat.format(date)
    days.set(day, label)
    return {
      file, day, label, time: date.getTime(), video: /^video\//i.test(file.mimeType),
      search: `${file.name} ${day} ${label}`.toLocaleLowerCase(),
    }
  }).sort((a, b) => b.time - a.time)
}

export type GalleryItems = ReturnType<typeof indexGallery>

export function filterGallery(items: GalleryItems, kind: GalleryFilter, query: string, oldest: boolean) {
  const term = query.trim().toLocaleLowerCase()
  const matches = items.filter(item => (kind === 'All' || item.video === (kind === 'Videos')) && item.search.includes(term))
  return oldest ? matches.reverse() : matches
}

// Uploads and sync can reorder the timeline while a preview is open.
export function selectedGalleryIndex(items: GalleryItems, id: string | null) {
  return id === null ? -1 : items.findIndex(item => item.file.id === id)
}
