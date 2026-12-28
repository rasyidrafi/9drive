const orders = new Map<string, 'newest' | 'oldest' | 'name' | 'name-desc' | 'largest' | 'smallest'>([
  ['Newest first', 'newest'], ['Oldest first', 'oldest'], ['Name A–Z', 'name'],
  ['Name Z–A', 'name-desc'], ['Largest first', 'largest'], ['Smallest first', 'smallest'],
])
export const fileOrderChoices = [...orders.keys()]
export const numberedFilePageSize = 40

export function fileSort(order: string) {
  return order === 'Name' ? 'name' : orders.get(order) ?? 'newest'
}

export function fileOrderForSort(sort: string | null) {
  return fileOrderChoices.find(order => fileSort(order) === sort) ?? 'Newest first'
}

type Resource = { name: string; sizeBytes?: string }

// WHY: Shared and Trash return complete collections in descending event-date order.
export function orderResources<T>(rows: T[], { order, resource }: { order: string; resource: (row: T) => Resource | null }) {
  const sort = orders.get(order)
  if (!sort || sort === 'newest') return rows
  if (sort === 'oldest') return [...rows].reverse()
  const byName = sort === 'name' || sort === 'name-desc'
  const direction = sort === 'name-desc' || sort === 'largest' ? -1 : 1
  return [...rows].sort((left, right) => {
    const first = resource(left)
    const second = resource(right)
    if (byName) return direction * (first?.name ?? '').localeCompare(second?.name ?? '')
    const leftSize = first?.sizeBytes
    const rightSize = second?.sizeBytes
    if (leftSize === undefined || rightSize === undefined) return Number(leftSize === undefined) - Number(rightSize === undefined)
    return direction * Number(BigInt(leftSize) - BigInt(rightSize))
  })
}

export function galleryOrder(label: string) {
  const order = orders.get(label) ?? 'newest'
  if (order === 'newest') return 'desc' as const
  if (order === 'oldest') return 'asc' as const
  return order
}

export function filePagePath({ path, order, starred, page }: { path: string; order: string; starred: boolean; page?: number }) {
  const params = new URLSearchParams(path.split('?')[1])
  params.set('limit', page === undefined ? '100' : String(numberedFilePageSize))
  params.set('sort', fileSort(order))
  if (page !== undefined) params.set('page', String(page))
  if (starred) params.set('starred', '1')
  return `/files?${params}`
}

export type FilePage<T> = {
  files: T[]
  total: number
  nextCursor: string | null
  page?: number
  folderCounts?: Record<string, number>
}

export function appendFilePage<T extends { id?: string }>(current: FilePage<T>, next: FilePage<T>) {
  if (next.nextCursor !== null && next.nextCursor !== '' && next.nextCursor === current.nextCursor) {
    throw new Error('File listing did not advance')
  }
  const seen = new Set(current.files.map(file => file.id))
  return { ...current, ...next, files: current.files.concat(next.files.filter(file => !seen.has(file.id))) }
}
