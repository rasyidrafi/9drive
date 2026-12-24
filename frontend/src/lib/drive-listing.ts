const fileSearchKeys = ['folderId', 'q', 'kind', 'accountId', 'minSize', 'maxSize', 'startDate', 'endDate'] as const

export function hasFileFilters(search: URLSearchParams) {
  return fileSearchKeys.some(key => key !== 'folderId' && !!search.get(key)?.trim())
}

export function driveFilesPath(search: URLSearchParams) {
  const params = new URLSearchParams()
  for (const key of fileSearchKeys) {
    const raw = search.get(key)
    const value = key === 'q' ? raw?.trim() : raw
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
