// WHY: A range reader may ignore its signal.
export async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let onAbort: () => void = () => undefined
  const cancellation = new Promise<void>((resolve) => {
    onAbort = () => resolve()
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const aborted = cancellation.then((): never => {
    signal.throwIfAborted()
    throw new Error('Unexpected abort event')
  })
  const work = Promise.resolve().then(() => {
    signal.throwIfAborted()
    return operation()
  })
  try {
    return await Promise.race([aborted, work])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
