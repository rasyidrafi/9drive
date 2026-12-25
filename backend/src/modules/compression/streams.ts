import type { Request, Response } from 'express'
import { pipeline } from 'node:stream/promises'
import { current, type Job, type ObjectInfo } from './provider.js'
import { HttpError } from '../../utils/http-error.js'

export function byteRange(range: string | undefined, size: bigint): [bigint, bigint] {
  if (!range && size > 0n) return [0n, size - 1n]
  const parts = /^bytes=(\d{0,20})-(\d{0,20})$/.exec(range ?? '')
  if (parts && (parts[1] || parts[2])) {
    const from = parts[1] ? BigInt(parts[1]) : size - BigInt(parts[2])
    const to = parts[1] && parts[2] ? BigInt(parts[2]) : size - 1n
    if (from < size && to >= from && size > 0n) return [from < 0n ? 0n : from, to < size ? to : size - 1n]
  }
  throw new HttpError(416, 'COMPRESSION_RANGE', 'Invalid byte range.')
}
export async function stream(req: Request, res: Response, job: Job, info: ObjectInfo, check: () => Promise<unknown>) {
  const [from, to] = byteRange(req.header('Range'), info.size)
  const input = await current(job).read(job.file, info.id, from, to, info.etag)
  const controller = new AbortController()
  const stop = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', stop)
  const timer = setInterval(() => { void check().catch(stop) }, 15_000)
  try {
    if (res.destroyed) return
    await check()
    if (req.header('Range')) res.status(206).set('Content-Range', `bytes ${from}-${to}/${info.size}`)
    res.set({ 'Accept-Ranges': 'bytes', 'Content-Length': String(to - from + 1n),
      'Content-Type': info.id === job.objectId ? job.outputMime! : job.mimeType,
      'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
    await pipeline(input, res, { signal: controller.signal })
  } catch (error) {
    if (!res.destroyed && !controller.signal.aborted) throw error
  } finally {
    clearInterval(timer)
    res.off('close', stop)
    input.destroy()
  }
}
