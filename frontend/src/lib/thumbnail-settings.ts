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

// Keep following accepted work after the preview closes. A newer save supersedes
// an older poll, and a session change must stop all private requests.
const watches = new Map<string, AbortController>()
function stopWatching(id: string) {
  watches.get(id)?.abort()
  watches.delete(id)
}
onSessionChange(() => { for (const id of watches.keys()) stopWatching(id) })

export function watchThumbnail(id: string, previous: ThumbnailSettings, report: (message: string, error?: boolean) => void) {
  stopWatching(id)
  const controller = new AbortController()
  const { signal } = controller
  watches.set(id, controller)
  let attempts = 0
  let timer: ReturnType<typeof setTimeout>
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  function schedule() {
    if (signal.aborted) return
    if (++attempts > 90) {
      stopWatching(id)
      report('Thumbnail update is taking longer than expected. Reopen the file to check it.')
      return
    }
    timer = setTimeout(check, Math.min(8000, attempts * 1000))
  }
  async function check() {
    try {
      const result = await getThumbnailSettings(id, signal)
      if (signal.aborted) return
      if (result.status === 'pending') return schedule()
      stopWatching(id)
      publishThumbnailPresentation(id, result, previous)
      if (result.status === 'failed') report('Frame extraction failed. Your previous thumbnail was kept.', true)
      else report('Thumbnail updated')
    } catch (error) {
      if (signal.aborted) return
      if ([401, 403, 404].includes((error as { status?: number }).status ?? 0)) stopWatching(id)
      else schedule()
    }
  }
  schedule()
}

export async function saveThumbnailSettings(id: string, previous: ThumbnailSettings, value: { x: number; y: number; timestampMs?: number | null },
  signal: AbortSignal, report: (message: string, error?: boolean) => void) {
  const result = await apiFetch<ThumbnailSettings>(endpoint(id), { method: 'PUT', body: JSON.stringify(value), signal })
  if (signal.aborted) return
  stopWatching(id)
  if (result.status === 'pending') {
    report('Preparing thumbnail. You can close the preview.')
    watchThumbnail(id, previous, report)
  } else {
    publishThumbnailPresentation(id, result, previous)
    report(value.timestampMs === null ? 'Automatic thumbnail restored' : 'Thumbnail updated')
  }
}
