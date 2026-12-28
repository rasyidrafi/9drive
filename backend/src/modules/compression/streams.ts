import { HTTP } from '../../utils/http-status.js'
import type { Response } from 'express'
import type { Readable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { conflict, current, type Job, type ObjectInfo } from './provider.js'
import { HttpError } from '../../utils/http-error.js'

const EMPTY_BYTES = 0n
const INCLUSIVE_RANGE_ADJUSTMENT = 1n
const ACCESS_CHECK_INTERVAL_MS = 15_000

function invalidRange(): never {
  throw new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'COMPRESSION_RANGE', 'Invalid byte range.')
}

function requestedRange(range: string, size: bigint): [bigint, bigint] {
  const parts = /^bytes=(\d{0,20})-(\d{0,20})$/.exec(range)
  if (parts === null) invalidRange()
  const [, first, last] = parts
  if (first === '' && last === '') invalidRange()
  const from = first === '' ? size - BigInt(last) : BigInt(first)
  const to = first === '' || last === '' ? size - INCLUSIVE_RANGE_ADJUSTMENT : BigInt(last)
  return [from, to]
}

export function byteRange(range: string | undefined, size: bigint): [bigint, bigint] {
  if (size <= EMPTY_BYTES) invalidRange()
  const end = size - INCLUSIVE_RANGE_ADJUSTMENT
  if (range === undefined || range === '') return [EMPTY_BYTES, end]
  const [from, to] = requestedRange(range, size)
  if (from >= size || to < from) invalidRange()
  return [from < EMPTY_BYTES ? EMPTY_BYTES : from, to > end ? end : to]
}

type StreamHeaders = {
  range: string | undefined; from: bigint; to: bigint; size: bigint; mime: string
}

function setStreamHeaders(res: Response, { range, from, to, size, mime }: StreamHeaders) {
  if (range !== undefined && range !== '') res.status(HTTP.PARTIAL_CONTENT).set('Content-Range', `bytes ${from}-${to}/${size}`)
  res.set({ 'Accept-Ranges': 'bytes', 'Content-Length': String(to - from + INCLUSIVE_RANGE_ADJUSTMENT),
    'Content-Type': mime,
    'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
}

type Delivery = {
  headers: StreamHeaders; input: Readable; check: () => Promise<unknown>; signal: AbortSignal; stop: () => void
}

async function deliver(res: Response, { input, headers, check, signal, stop }: Delivery) {
  const completion = finished(input, { cleanup: true }).catch(() => undefined)
  const closeInput = () => { input.destroy() }
  signal.addEventListener('abort', closeInput, { once: true })
  try {
    signal.throwIfAborted()
    await check()
    signal.throwIfAborted()
    setStreamHeaders(res, headers)
    const timer = setInterval(() => { void check().catch(stop) }, ACCESS_CHECK_INTERVAL_MS)
    try { await pipeline(input, res, { signal }) }
    finally { clearInterval(timer) }
  } finally {
    signal.removeEventListener('abort', closeInput)
    closeInput()
    await completion
  }
}

export async function stream(res: Response, { range, job, info, check }: {
  range: string | undefined
  job: Job
  info: ObjectInfo
  check: () => Promise<unknown>
}) {
  const [from, to] = byteRange(range, info.size)
  const mime = info.id === job.objectId ? job.outputMime : info.id === job.file.providerFileId ? job.mimeType : info.mimeType
  if (mime === null) conflict()
  const controller = new AbortController()
  const stop = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', stop)
  try {
    if (res.destroyed) return
    const input = await current(job).read(job.file, { id: info.id, start: from, end: to, etag: info.etag })
    await deliver(res, { input, check, signal: controller.signal, stop, headers: { range, from, to, size: info.size, mime } })
  } catch (error) {
    if (!res.destroyed && !controller.signal.aborted) throw error
  } finally {
    res.off('close', stop)
  }
}
