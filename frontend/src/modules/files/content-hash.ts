import type { UploadContentHash } from '@/modules/files/content-hash-core'

// DESIGN: One worker per selection. The caller awaits each file before posting the next.
export function createUploadHasher(signal: AbortSignal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./content-hash.worker.ts', import.meta.url), { type: 'module' })
  async function hash(file: File): Promise<UploadContentHash> {
    signal.throwIfAborted()
    let abort: (() => void) | undefined
    try {
      return await new Promise<UploadContentHash>((resolve, reject) => {
        abort = () => reject(new DOMException('Hashing canceled', 'AbortError'))
        signal.addEventListener('abort', abort, { once: true })
        const fail = () => reject(new Error('Upload hash worker failed'))
        worker.onerror = event => { event.preventDefault(); fail() }
        worker.onmessageerror = fail
        worker.onmessage = ({ data }: MessageEvent<UploadContentHash | null>) => {
          if (data) resolve(data)
          else fail()
        }
        worker.postMessage(file)
      })
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
    }
  }
  return { hash, close: () => worker.terminate() }
}
