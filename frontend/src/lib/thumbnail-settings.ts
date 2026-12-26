import { apiFetch } from './api'
import { onSessionChange } from './auth'
import { publishThumbnailPresentation } from './thumbnail-presentation'

export type ThumbnailSettings = {
  x: number
  y: number
  timestampMs: number | null
  status: 'ready' | 'pending' | 'failed'
  thumbnailVersion: string
}

const endpoint = (id: string) => `/files/${encodeURIComponent(id)}/thumbnail-settings`
export function getThumbnailSettings(id: string, signal: AbortSignal) {
  return apiFetch<ThumbnailSettings>(endpoint(id), { signal, cache: 'no-store' })
}

const MAX_WATCH_ATTEMPTS = 90
const WATCH_DELAY_STEP_MS = 1000
const MAX_WATCH_DELAY_MS = 8000
const UNAUTHORIZED = 401
const FORBIDDEN = 403
const NOT_FOUND = 404
const TERMINAL_WATCH_STATUSES = new Set([UNAUTHORIZED, FORBIDDEN, NOT_FOUND])

function isTerminalWatchError(error: unknown) {
  return (
    error !== null &&
    typeof error === 'object' &&
    'status' in error &&
    typeof error.status === 'number' &&
    TERMINAL_WATCH_STATUSES.has(error.status)
  )
}

const watches = new Map<string, AbortController>()
function stopWatching(id: string) {
  watches.get(id)?.abort()
  watches.delete(id)
}
onSessionChange(() => {
  for (const id of watches.keys()) stopWatching(id)
})

type WatchThumbnailOptions = {
  id: string
  previous: ThumbnailSettings
  report: (message: string, error?: boolean) => void
}

export function watchThumbnail({ id, previous, report }: WatchThumbnailOptions) {
  stopWatching(id)
  const controller = new AbortController()
  const { signal } = controller
  watches.set(id, controller)
  let attempts = 0
  let timer: ReturnType<typeof setTimeout>
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  function schedule() {
    if (signal.aborted) return
    if (++attempts > MAX_WATCH_ATTEMPTS) {
      stopWatching(id)
      report('Thumbnail update is taking longer than expected. Reopen the file to check it.')
      return
    }
    timer = setTimeout(check, Math.min(MAX_WATCH_DELAY_MS, attempts * WATCH_DELAY_STEP_MS))
  }
  async function check() {
    try {
      const result = await getThumbnailSettings(id, signal)
      if (signal.aborted) return
      if (result.status === 'pending') return schedule()
      stopWatching(id)
      publishThumbnailPresentation(id, { value: result, previous })
      if (result.status === 'failed')
        report('Frame extraction failed. Your previous thumbnail was kept.', true)
      else report('Thumbnail updated')
    } catch (error) {
      if (signal.aborted) return
      if (isTerminalWatchError(error)) stopWatching(id)
      else schedule()
    }
  }
  schedule()
}

export async function saveThumbnailSettings({
  id,
  previous,
  value,
  signal,
  report,
}: WatchThumbnailOptions & {
  value: { x: number; y: number; timestampMs?: number | null }
  signal: AbortSignal
}) {
  const result = await apiFetch<ThumbnailSettings>(endpoint(id), {
    method: 'PUT',
    body: JSON.stringify(value),
    signal,
  })
  if (signal.aborted) return
  stopWatching(id)
  if (result.status === 'pending') {
    report('Preparing thumbnail. You can close the preview.')
    watchThumbnail({ id, previous, report })
  } else {
    publishThumbnailPresentation(id, { value: result, previous })
    report(value.timestampMs === null ? 'Automatic thumbnail restored' : 'Thumbnail updated')
  }
}
