import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createLatestDriveRequest } from '@/lib/drive-listing'

type DriveListingOptions<T> = {
  path: string | null
  load: (path: string, signal: AbortSignal) => Promise<T>
  fallbackError: string
}

export function useDriveListing<T>({ path, load, fallbackError }: DriveListingOptions<T>) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>()
  const reloadRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const reload = useCallback(() => reloadRef.current?.(), [])

  useLayoutEffect(() => {
    if (path === null) return
    const request = createLatestDriveRequest()
    const reloadCurrentPath = () => request.run({
      load: (signal) => load(path, signal),
      onSuccess: (data) => setResult({ path, data }),
      onError: (error) => setResult((old) => ({
        path,
        data: old?.path === path ? old.data : undefined,
        error: error instanceof Error ? error.message : fallbackError,
      })),
    })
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
