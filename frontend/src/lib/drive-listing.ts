const fileSearchKeys = ['folderId', 'q', 'kind', 'accountId', 'minSize', 'maxSize', 'startDate', 'endDate'] as const

export function hasFileFilters(search: URLSearchParams) {
  return fileSearchKeys.some(key => key !== 'folderId' && (search.get(key)?.trim() ?? '') !== '')
}

export function driveLocation(params: URLSearchParams, clear = false) {
  const search = new URLSearchParams()
  const folder = params.get('folderId')
  if (folder !== null && folder !== '') search.set('folderId', folder)
  if (!clear && hasFileFilters(params)) return { pathname: '/search', search: params.toString() }
  return { pathname: '/all-files', search: search.toString() }
}

export function driveDateFieldValue(raw: string | null) {
  const day = raw?.split('T')[0] ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return ''
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().split('T')[0] === day ? day : ''
}

function driveDateBound(raw: string | null, endExclusive: boolean) {
  const day = driveDateFieldValue(raw)
  if (!day) return ''
  const date = new Date(`${day}T00:00:00Z`)
  if (endExclusive) date.setUTCDate(date.getUTCDate() + 1)
  return new Date(`${date.toISOString().split('T')[0]}T00:00:00`).toISOString()
}

export function driveFilesPath(search: URLSearchParams, rootOnly = false) {
  const params = new URLSearchParams(rootOnly ? 'rootOnly=1' : '')
  for (const key of fileSearchKeys) {
    const raw = search.get(key)
    const value = fileFilterValue(key, raw)
    if (value != null && value !== '') params.set(key, value)
  }
  return params.size ? `/files?${params}` : '/files'
}

function fileFilterValue(key: (typeof fileSearchKeys)[number], raw: string | null) {
  if (key === 'startDate' || key === 'endDate') return driveDateBound(raw, key === 'endDate')
  return key === 'q' ? raw?.trim() : raw
}

type DriveRequestOptions<T> = {
  load: (signal: AbortSignal) => Promise<T>
  onSuccess: (data: T) => void
  onError?: (error: unknown) => void
}

export function createLatestDriveRequest() {
  let active: AbortController | undefined
  function cancel() {
    active?.abort()
    active = undefined
  }
  return {
    cancel,
    async run<T>({ load, onSuccess, onError }: DriveRequestOptions<T>) {
      cancel()
      const request = new AbortController()
      active = request
      try {
        const data = await load(request.signal)
        if (!request.signal.aborted) onSuccess(data)
      } catch (error) {
        if (!request.signal.aborted) onError?.(error)
      }
    },
  }
}
