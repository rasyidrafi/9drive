export function filePagePath({ path, order, starred }: { path: string; order: string; starred: boolean }) {
  const params = new URLSearchParams(path.split('?')[1])
  params.set('limit', '100')
  params.set('sort', order === 'Name' ? 'name' : order === 'Oldest first' ? 'oldest' : 'newest')
  if (starred) params.set('starred', '1')
  return `/files?${params}`
}

export type FilePage<T> = {
  files: T[]
  total: number
  nextCursor: string | null
  folderCounts?: Record<string, number>
}

export function appendFilePage<T extends { id?: string }>(current: FilePage<T>, next: FilePage<T>) {
  if (next.nextCursor !== null && next.nextCursor !== '' && next.nextCursor === current.nextCursor) {
    throw new Error('File listing did not advance')
  }
  const seen = new Set(current.files.map(file => file.id))
  return { ...current, ...next, files: current.files.concat(next.files.filter(file => !seen.has(file.id))) }
}
