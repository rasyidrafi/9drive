import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '@/modules/storage/storage-feedback'
import { MEDIA_CHANGED_EVENT, type MediaOverview } from './media'

const REFRESH_INTERVAL_MS = 15_000

export function useMediaOverview(load: (signal: AbortSignal) => Promise<MediaOverview>) {
  const [data, setData] = useState<MediaOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const sequence = useRef(0)

  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const attempt = ++sequence.current
    setLoading(true)
    try {
      const overview = await load(controller.signal)
      if (controller.signal.aborted || attempt !== sequence.current) return
      setData(overview)
      setError('')
    } catch (reason) {
      if (controller.signal.aborted || attempt !== sequence.current) return
      setError(errorMessage(reason, 'Could not load media settings.'))
    } finally {
      setLoading((current) => (attempt === sequence.current ? false : current))
    }
  }, [load])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh()
    }, REFRESH_INTERVAL_MS)
    const onChanged = () => {
      void refresh()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener(MEDIA_CHANGED_EVENT, onChanged)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener(MEDIA_CHANGED_EVENT, onChanged)
      document.removeEventListener('visibilitychange', onVisibility)
      request.current?.abort()
      sequence.current++
    }
  }, [refresh])

  return { data, setData, loading, error, refresh }
}
