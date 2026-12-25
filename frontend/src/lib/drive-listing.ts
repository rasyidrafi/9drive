const fileSearchKeys = ['folderId', 'q', 'kind', 'accountId', 'minSize', 'maxSize', 'startDate', 'endDate'] as const

export function hasFileFilters(search: URLSearchParams) {
  return fileSearchKeys.some(key => key !== 'folderId' && !!search.get(key)?.trim())
}

export function driveLocation(params: URLSearchParams, clear = false) {
  const search = new URLSearchParams()
  const folder = params.get('folderId')
  if (folder) search.set('folderId', folder)
  if (!clear && hasFileFilters(params)) return { pathname: '/search', search: params.toString() }
  return { pathname: '/all-files', search: search.toString() }
}

export function driveDateFieldValue(raw: string | null) {
  // Older links stored the selected calendar day as a UTC timestamp.
  const day = raw?.split('T')[0] ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return ''
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : ''
}

function driveDateBound(raw: string | null, endExclusive: boolean) {
  const day = driveDateFieldValue(raw)
  if (!day) return ''
  // Advance the calendar day before interpreting it as local midnight, not by
  // adding 24 hours to a local instant (days can be shorter or longer at DST).
  const date = new Date(`${day}T00:00:00Z`)
  if (endExclusive) date.setUTCDate(date.getUTCDate() + 1)
  return new Date(`${date.toISOString().split('T')[0]}T00:00:00`).toISOString()
}

export function driveFilesPath(search: URLSearchParams) {
  const params = new URLSearchParams()
  for (const key of fileSearchKeys) {
    const raw = search.get(key)
    const value = key === 'startDate' || key === 'endDate'
      ? driveDateBound(raw, key === 'endDate')
      : key === 'q' ? raw?.trim() : raw
    if (value) params.set(key, value)
  }
  return params.size ? `/files?${params}` : '/files'
}

// Replacing a request also invalidates its result, even if the loader ignores abort.
export function createLatestDriveRequest() {
  let active: AbortController | undefined
  function cancel() {
    active?.abort()
    active = undefined
  }
  return {
    cancel,
    async run<T>(load: (signal: AbortSignal) => Promise<T>, onSuccess: (data: T) => void, onError?: (error: unknown) => void) {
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
