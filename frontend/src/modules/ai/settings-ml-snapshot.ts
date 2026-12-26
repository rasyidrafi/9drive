import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react'

export type Snapshot<T> = {
  data: T | null
  setData: Dispatch<SetStateAction<T | null>>
  loading: boolean
  failed: boolean
  reload: () => void
}

export function useSnapshot<T>(read: (signal: AbortSignal) => Promise<T>): Snapshot<T> {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => {
    setLoading(true)
    setFailed(false)
    setRevision((value) => value + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setData(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [read, revision])

  return { data, setData, loading, failed, reload }
}
