import { pipeline } from 'node:stream/promises'
import type { File } from '@prisma/client'
import type { Request, Response } from 'express'
import { recoveryDirectory } from '../../config/recovery.js'
import { HTTP } from '../../utils/http-status.js'
import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { resolvePreview } from '../renditions/session.js'
import { checkArtifactIntegrity } from './artifact-proof-cache.js'
import { openRecoveryArtifact } from './artifacts.js'

import { artifactPattern, recoveryPublication, type RecoveryPublication } from './publication.js'

export async function lookupRecoveryPresentation(
  file: File,
): Promise<RecoveryPublication | undefined> {
  if (recoveryDirectory() === undefined || file.contentSha256 === null || file.contentSha256 === '' || file.pendingSha256 !== null) return undefined
  const job = await prisma.mediaRecoveryJob.findFirst({
    where: {
      userId: file.userId,
      fileId: file.id,
      sourceVersion: sourceVersion(file),
      sourceSha256: file.contentSha256,
      status: 'READY',
      artifactKey: { not: null },
      outcome: { in: ['NORMAL', 'REPAIRED', 'PARTIAL'] },
      file: {
        id: file.id,
        userId: file.userId,
        provider: file.provider,
        connectedAccountId: file.connectedAccountId,
        providerFileId: file.providerFileId,
        checksum: file.checksum,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        status: 'active',
        deletedAt: null,
        pendingSha256: null,
        contentSha256: file.contentSha256,
        connectedAccount: { status: 'connected' },
        user: { status: 'active' },
      },
    },
    orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
  })
  return job === null ? undefined : recoveryPublication(job)
}

export type RecoveryRange = { start: number; end: number } | 'unsatisfiable'
const zero = 0n
const one = 1n
const byteRange = /^bytes=(\d{0,24})-(\d{0,24})$/

function suffixRange(suffix: bigint, total: bigint): RecoveryRange {
  if (suffix === zero) return 'unsatisfiable'
  return { start: Number(suffix >= total ? zero : total - suffix), end: Number(total - one) }
}

export function parseRecoveryRange(header: string | undefined, size: number): RecoveryRange | undefined {
  if (header === undefined) return undefined
  const match = byteRange.exec(header)
  if (match === null || !Number.isSafeInteger(size) || size <= 0) return 'unsatisfiable'
  const [, first, last] = match
  const total = BigInt(size)
  if (first === '') return suffixRange(BigInt(last), total)
  const start = BigInt(first)
  const end = last === '' ? total - one : BigInt(last)
  if (start >= total || end < start) return 'unsatisfiable'
  return { start: Number(start), end: Number(end >= total ? total - one : end) }
}

async function resolveRecovery(token: string) {
  return await lookupRecoveryPresentation(await resolvePreview(token))
}

function samePublication(presentation: RecoveryPublication, current: RecoveryPublication | undefined) {
  return current !== undefined && current.artifactKey === presentation.artifactKey &&
    current.outputDigest === presentation.outputDigest && current.outputBytes === presentation.outputBytes &&
    current.outputMime === presentation.outputMime && current.outcome === presentation.outcome &&
    current.coverage?.frames === presentation.coverage?.frames
}

type Delivery = {
  req: Request; res: Response; root: string; token: string; presentation: RecoveryPublication; signal: AbortSignal
}
type OpenArtifact = Awaited<ReturnType<typeof openRecoveryArtifact>>
async function streamArtifact({ req, res, presentation, signal }: Delivery, opened: OpenArtifact) {
  const size = Number(presentation.outputBytes)
  const hasIfRange = req.headers['if-range'] !== undefined
  const range = parseRecoveryRange(hasIfRange ? undefined : req.headers.range, size)
  res.set('Accept-Ranges', 'bytes').set('Content-Type', presentation.outputMime)
  if (range === 'unsatisfiable') return res.status(HTTP.RANGE_NOT_SATISFIABLE).set('Content-Range', `bytes */${size}`).end()
  const start = range?.start ?? 0
  const end = range?.end ?? size - 1
  res.status(range === undefined ? HTTP.OK : HTTP.PARTIAL_CONTENT).set('Content-Length', String(end - start + 1))
  if (range !== undefined) res.set('Content-Range', `bytes ${start}-${end}/${size}`)
  if (req.method === 'HEAD') return res.end()
  await pipeline(opened.handle.createReadStream({ start, end, autoClose: false }), res, { signal }).catch((error: Error) => {
    if (!signal.aborted) res.destroy(error)
  })
}

async function deliverVerified(options: Delivery) {
  const { res, root, token, presentation, signal } = options
  let opened: OpenArtifact | undefined
  try {
    opened = await openRecoveryArtifact(root, presentation.artifactKey)
    const integrity = await checkArtifactIntegrity({ handle: opened.handle, expectedBytes: presentation.outputBytes,
      expectedDigest: presentation.outputDigest, signal })
    if (integrity === 'busy') return res.status(HTTP.SERVICE_UNAVAILABLE).set('Retry-After', '1').end()
    if (integrity === 'invalid') return res.status(HTTP.NOT_FOUND).end()
    // WHY: A cold integrity check can take time, so recheck the session and publication before serving.
    if (!samePublication(presentation, await resolveRecovery(token))) return res.status(HTTP.NOT_FOUND).end()
    signal.throwIfAborted()
    return await streamArtifact(options, opened)
  } catch (error) {
    if (signal.aborted) return
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return res.status(HTTP.NOT_FOUND).end()
    throw error
  } finally {
    await opened?.handle.close()
  }
}

export async function deliverRecovery(req: Request, res: Response) {
  res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff')
  const token = String(req.params.token)
  const artifactKey = String(req.params.artifactKey)
  const root = recoveryDirectory()
  if (root === undefined || !artifactPattern.test(artifactKey)) return res.status(HTTP.NOT_FOUND).end()
  const presentation = await resolveRecovery(token)
  if (presentation?.artifactKey !== artifactKey) return res.status(HTTP.NOT_FOUND).end()
  const controller = new AbortController()
  const abort = () => { if (!res.writableEnded) controller.abort() }
  res.once('close', abort)
  try { return await deliverVerified({ req, res, root, token, presentation, signal: controller.signal }) }
  finally { res.off('close', abort) }
}
