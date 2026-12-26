import { useEffect, useState } from 'react'

export function usePrivateList<Item>(load: (signal: AbortSignal) => Promise<Item[]>) {
  const [items, setItems] = useState<Item[] | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void load(signal).then(
      (items) => {
        if (signal.aborted) return
        setItems(items)
        setStatus('ready')
      },
      () => {
        if (!signal.aborted) setStatus('error')
      },
    )
    return () => controller.abort()
  }, [load, version])

  function reload() {
    setStatus('loading')
    setVersion((previous) => previous + 1)
  }

  return { items, setItems, loading: status === 'loading', error: status === 'error', reload }
}
