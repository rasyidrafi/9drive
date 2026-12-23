// A fast scroll must not start one provider download for every tile passed.
export function createThumbnailQueue(limit: number) {
  const pending = new Set<() => void>()
  let active = 0

  function drain() {
    for (const start of pending) {
      if (active >= limit) break
      pending.delete(start)
      active++
      start()
    }
  }

  return (load: () => Promise<void>, signal: AbortSignal) => {
    if (signal.aborted) return
    const remove = () => pending.delete(start)
    const start = () => {
      signal.removeEventListener('abort', remove)
      void load().finally(() => {
        active--
        drain()
      })
    }
    signal.addEventListener('abort', remove, { once: true })
    pending.add(start)
    drain()
  }
}
