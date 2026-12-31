// WHY: A stalled provider read must abandon its verification slot promptly.
// WHY: Abandoning releases the lease so the coordinator defers a retry, not corruption.
// WHY: Renewal and the hard deadline stay as outer bounds; this bounds silence between chunks.
export const verificationReadIdleMs = 60_000

export function idleAbortSignal(signal: AbortSignal, idleMs = verificationReadIdleMs) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const stopTimer = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }
  const arm = () => {
    stopTimer()
    timer = setTimeout(() => controller.abort(), idleMs)
    timer.unref()
  }
  const onAbort = () => stopTimer()
  signal.addEventListener('abort', onAbort, { once: true })
  arm()
  return {
    signal: AbortSignal.any([signal, controller.signal]),
    progress() {
      if (!signal.aborted && !controller.signal.aborted) arm()
    },
    stop() {
      stopTimer()
      signal.removeEventListener('abort', onAbort)
    },
  }
}
