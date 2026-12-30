import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Response } from 'express'
import type { ProcessingJob } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { provider } from '../compression/provider.js'
import { sourceVersion } from '../media/version.js'
import { pinnedRecoveryPresentation } from '../media/recovered-input.js'
import { assertOriginalPreviewAllowed } from '../recovery/restrictions.js'
import { inspectVersion } from '../renditions/source.js'
import { changed } from '../renditions/source-provider.js'
import { signArtifactInput, verifyArtifactHead } from '../s3/direct-artifact.js'
import { processingDir } from './processing-store.js'
import { sourcePin } from '../s3/source-condition.js'
import { offerInput } from './signed-input.js'

const MAX_PREVIEW_BYTES = 2_097_152
const preview = z.strictObject({
  key: z.string().regex(/^\.9drive-private\/processing\/[a-f0-9-]{36}\/frame-\d{1,2}\.webp\/[a-f0-9]{64}$/),
  bytes: z.int().positive().max(MAX_PREVIEW_BYTES), digest: z.string().regex(/^[a-f0-9]{64}$/), mime: z.literal('image/webp'),
}).refine(item => item.key.endsWith(`/${item.digest}`))
const reference = z.strictObject({
  id: z.string().min(1), version: z.string().regex(/^[a-f0-9]{64}$/),
  etag: z.string().min(1).optional(), preview: preview.optional(),
  recoveryPin: z.string().regex(/^recovery:[a-f0-9]{64}:[a-f0-9]{64}$/).optional(),
})
const metadata = (id: string) => join(processingDir(id), 'source.json')
export type SourceRef = { id: string; version: string; size: number; preview?: z.infer<typeof preview>; recoveryPin?: string }
type Owner = { userId: string; inputBytes: bigint }

async function load(ref: Omit<SourceRef, 'size'>, owner: Owner) {
  const file = await prisma.file.findFirst({ where: { id: ref.id, userId: owner.userId, status: 'active', deletedAt: null, pendingSha256: null, provider: 's3' },
    include: { connectedAccount: true } })
  if (!file || file.id !== ref.id || file.userId !== owner.userId || sourceVersion(file) !== ref.version) throw changed()
  if (ref.recoveryPin != null) {
    const artifact = await pinnedRecoveryPresentation(file, ref.recoveryPin)
    if ((ref.preview ? BigInt(ref.preview.bytes) : BigInt(artifact.bytes)) !== owner.inputBytes) throw changed()
  } else {
    if ((ref.preview ? BigInt(ref.preview.bytes) : file.sizeBytes) !== owner.inputBytes) throw changed()
    await assertOriginalPreviewAllowed(file)
  }
  provider(file)
  return file
}

// WHY: Coordinators and the API share only receipts and source identities. Tickets never go on disk.
export async function prepareSource(id: string, options: Owner & { ref: SourceRef; signal: AbortSignal }) {
  const { ref, signal, inputBytes: total } = options
  const file = await load(ref, options)
  const inspect = async () => {
    signal.throwIfAborted()
    if (ref.preview) {
      await verifyArtifactHead(file, preview.parse(ref.preview))
      return undefined
    }
    if (ref.recoveryPin != null) {
      const artifact = await pinnedRecoveryPresentation(file, ref.recoveryPin)
      await verifyArtifactHead(file, artifact)
      return undefined
    }
    const info = await inspectVersion(file, { store: provider(file), total, length: total, signal })
    return sourcePin(info, { digest: file.contentSha256 })
  }
  const etag = await inspect()
  const record = reference.parse({ id: ref.id, version: ref.version, etag, preview: ref.preview, recoveryPin: ref.recoveryPin })
  await writeFile(metadata(id), JSON.stringify(record), { flag: 'wx', mode: 0o600 })
  return async () => {
    await load(ref, options)
    if (await inspect() !== etag) throw changed()
  }
}

// WHY: AI producers and the ticket API share a process. A restart invalidates their consent checks.
const checks = new Map<string, () => Promise<void>>()
export function registerPreviewCheck(id: string, check: () => Promise<void>) {
  checks.set(id, check)
}
export function discardPreviewCheck(id: string) {
  checks.delete(id)
}

async function checkPreviewLease(job: ProcessingJob) {
  if (job.task !== 'ai.preview' && job.task !== 'people.thumbnail') return
  const check = checks.get(job.id)
  if (!check) throw changed()
  await check()
  if (checks.get(job.id) !== check) throw changed()
}

export async function processingSource(job: ProcessingJob) {
  await checkPreviewLease(job)
  const raw = await readFile(metadata(job.id), 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  })
  if (raw === null) return null
  const ref = reference.parse(JSON.parse(raw))
  if ((job.task === 'people.thumbnail') !== Boolean(ref.preview) ||
    (!ref.preview && ref.etag === undefined && ref.recoveryPin === undefined)) throw changed()
  return { file: await load(ref, job), etag: ref.etag, preview: ref.preview, recoveryPin: ref.recoveryPin, leaseExpiresAt: job.leaseExpiresAt }
}

export async function serveProviderInput(res: Response, options: { job: ProcessingJob; check: () => Promise<unknown> }) {
  const { job, check } = options
  const source = await processingSource(job)
  if (!source) return false
  const checkSource = async () => { await check(); if (!await processingSource(job)) throw changed() }
  if (source.preview) {
    const ticket = await signArtifactInput(source.file, { ...source.preview, expiresAt: job.leaseExpiresAt })
    await checkSource()
    res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
  } else if (source.recoveryPin != null) {
    const artifact = await pinnedRecoveryPresentation(source.file, source.recoveryPin)
    if (BigInt(artifact.bytes) !== job.inputBytes) throw changed()
    const ticket = await signArtifactInput(source.file, { ...artifact, expiresAt: job.leaseExpiresAt })
    await checkSource()
    res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
  } else await offerInput(res, { ...source, check: checkSource })
  return true
}
