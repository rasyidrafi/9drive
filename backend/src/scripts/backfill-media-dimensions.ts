import type { Prisma } from '@prisma/client'
import { prisma } from '../config/prisma.js'
import { recordMediaDimensions } from '../modules/files/media-dimensions.js'
import { openOrigin, type Source, validateOrigin } from '../modules/media/input-origin.js'
import type { MediaDimensions } from '../modules/media-frames/dimensions.js'
import { imageDimensions } from '../modules/media-frames/image-dimensions.js'
import { sampleVideo } from '../modules/media-frames/sample.js'
import { maxImageBytes } from '../modules/media-frames/timeline.js'
import type { RangeReadOptions } from '../modules/media-frames/types.js'

const PAGE_SIZE = 50
const IMAGE_PREFIX_BYTES = 524_288
const FILE_TIMEOUT_MS = 45_000
const READ_TIMEOUT_MS = 15_000
const candidates = {
  status: 'active', deletedAt: null,
  AND: [
    { OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }] },
    { OR: [{ mediaWidth: null }, { mediaHeight: null }] },
  ],
} satisfies Prisma.FileWhereInput

async function readSource(source: Source, { start, end, signal }: RangeReadOptions) {
  const length = end - start + 1
  const selection = {
    start: BigInt(start), end: BigInt(end), length: BigInt(length),
    partial: start !== 0 || BigInt(length) !== source.file.sizeBytes,
  }
  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
  const origin = await openOrigin(source, { selection, signal: boundedSignal })
  try {
    validateOrigin(origin, { selection, total: source.file.sizeBytes })
    const output = Buffer.allocUnsafe(length)
    let offset = 0
    for await (const chunk of origin.body as AsyncIterable<Buffer>) {
      boundedSignal.throwIfAborted()
      if (!Buffer.isBuffer(chunk) || offset + chunk.length > length) throw new Error('Unexpected media range length')
      chunk.copy(output, offset)
      offset += chunk.length
    }
    if (offset !== length) throw new Error('Incomplete media range')
    return output
  } finally {
    origin.close()
  }
}

async function probe(source: Source, signal: AbortSignal) {
  const total = Number(source.file.sizeBytes)
  if (!Number.isSafeInteger(total) || total <= 0) return undefined
  const read = (range: RangeReadOptions) => readSource(source, range)
  if (source.file.mimeType.toLowerCase().startsWith('video/')) {
    let dimensions: MediaDimensions | undefined
    await sampleVideo({ total, read, signal, onDimensions: (value) => { dimensions = value } })
    return dimensions
  }
  const first = Math.min(total, IMAGE_PREFIX_BYTES)
  const dimensions = await imageDimensions(await read({ start: 0, end: first - 1, total, signal }))
  if (dimensions || first === total) return dimensions
  const max = Math.min(total, maxImageBytes)
  return await imageDimensions(await read({ start: 0, end: max - 1, total, signal }))
}

async function indexFile(source: Source, shutdown: AbortSignal) {
  const { file, account } = source
  if (account.userId !== file.userId || account.status !== 'connected' || account.provider !== file.provider) return 'unavailable'
  try {
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(FILE_TIMEOUT_MS)])
    const dimensions = await probe(source, signal)
    signal.throwIfAborted()
    if (!dimensions) return 'unsupported'
    return await recordMediaDimensions(file, dimensions) ? 'saved' : 'notSaved'
  } catch {
    // WHY: Do not print provider errors, file names, identifiers or URLs.
    return 'unavailable'
  }
}

type Totals = Map<Awaited<ReturnType<typeof indexFile>>, number>

async function indexPage(page: Source[], { shutdown, totals }: { shutdown: AbortSignal; totals: Totals }) {
  for (const source of page) {
    if (shutdown.aborted) break
    const result = await indexFile(source, shutdown)
    totals.set(result, (totals.get(result) ?? 0) + 1)
  }
}

function finishBackfill(totals: Totals, interrupted: boolean) {
  process.stdout.write(`${JSON.stringify({ event: interrupted ? 'interrupted' : 'finished', ...Object.fromEntries(totals) })}\n`)
  if (interrupted) process.exitCode = 130
  else if ((totals.get('unavailable') ?? 0) + (totals.get('notSaved') ?? 0) > 0) process.exitCode = 1
}

async function backfill(shutdown: AbortSignal) {
  const totals: Totals = new Map([['saved', 0], ['unsupported', 0], ['unavailable', 0], ['notSaved', 0]])
  let after: string | undefined
  for (;;) {
    const page = await prisma.file.findMany({
      where: { ...candidates, ...(after === undefined ? {} : { id: { gt: after } }) },
      orderBy: { id: 'asc' }, take: PAGE_SIZE, include: { connectedAccount: true },
    })
    if (page.length === 0) break
    await indexPage(page.map(file => ({ file, account: file.connectedAccount })), { shutdown, totals })
    after = page.at(-1)?.id
    process.stdout.write(`${JSON.stringify({ event: 'progress', ...Object.fromEntries(totals) })}\n`)
    if (shutdown.aborted) break
  }
  finishBackfill(totals, shutdown.aborted)
}

async function main() {
  const mode = process.argv[2]
  if (mode !== '--apply' && mode !== '--dry-run') throw new Error('Choose --dry-run or --apply')
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const pending = await prisma.file.count({ where: candidates })
    process.stdout.write(`${JSON.stringify({ event: 'candidates', pending })}\n`)
    if (mode === '--apply') await backfill(shutdown.signal)
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    await prisma.$disconnect()
  }
}

if (import.meta.main) {
  await main().catch(() => {
    process.stderr.write('Media dimension backfill failed. No provider details were logged.\n')
    process.exitCode = 1
  })
}
