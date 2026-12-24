import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createLatestDriveRequest } from '@/lib/drive-listing'

export function useDriveListing<T>(path: string | null, load: (path: string, signal: AbortSignal) => Promise<T>, fallbackError: string) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>()
  const reloadRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const reload = useCallback(() => reloadRef.current?.(), [])

  useLayoutEffect(() => {
    if (path === null) return
    const request = createLatestDriveRequest()
    const reloadCurrentPath = () => request.run(
      (signal) => load(path, signal),
      (data) => setResult({ path, data }),
      (error) => setResult((old) => ({
        path,
        data: old?.path === path ? old.data : undefined,
        error: error instanceof Error ? error.message : fallbackError,
      })),
    )
    // Mutations can finish after navigation. Their stable reload targets the committed path.
    reloadRef.current = reloadCurrentPath
    void reloadCurrentPath()
    return () => {
      reloadRef.current = undefined
      request.cancel()
    }
  }, [path, load, fallbackError])

  const current = result?.path === path ? result : undefined
  return { data: current?.data, error: current?.error, pending: path !== null && !current, reload }
}
