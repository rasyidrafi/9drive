import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Response } from 'express'
import type { ProcessingJob } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { recoveryRestrictionsEnabled } from '../../config/recovery.js'
import { provider } from '../compression/provider.js'
import { sourceVersion } from '../media/version.js'
import { assertLegacyPreviewAllowed } from '../recovery/restrictions.js'
import { inspectVersion } from '../renditions/source.js'
import { jobDirectory, loadJob, renditionRoot } from '../renditions/queue.js'
import { current } from '../renditions/worker-fs.js'
import { renditionVersionPattern } from '../renditions/queue-records.js'
import { changed, openSource } from '../renditions/source-provider.js'
import { processingDir } from './processing-store.js'
import { offerInput } from './signed-input.js'

const VERSION_LENGTH = 64
const reference = z.strictObject({ id: z.string().min(1), version: z.string().length(VERSION_LENGTH), etag: z.string().min(1) })
const metadata = (id: string) => join(processingDir(id), 'source.json')
export type SourceRef = { id: string; version: string; size: number }

type Owner = { userId: string; inputBytes: bigint }
async function load(ref: Pick<SourceRef, 'id' | 'version'>, owner: Owner) {
  const file = await prisma.file.findFirst({ where: { id: ref.id, userId: owner.userId, status: 'active', deletedAt: null, provider: 's3' },
    include: { connectedAccount: true } })
  if (!file || file.sizeBytes !== owner.inputBytes || sourceVersion(file) !== ref.version) throw changed()
  await assertLegacyPreviewAllowed(file)
  provider(file)
  return file
}

// WHY: Coordinators and API share the job workspace, not process memory. Never persist a signed URL there.
export async function prepareSource(id: string, options: Owner & { ref: SourceRef; signal: AbortSignal }) {
  const { ref, signal, inputBytes: total } = options
  const file = await load(ref, options)
  const inspect = async () => await inspectVersion(file, { store: provider(file), total, length: total, signal })
  const { etag } = await inspect()
  await writeFile(metadata(id), JSON.stringify({ id: ref.id, version: ref.version, etag }), { flag: 'wx', mode: 0o600 })
  return async () => {
    await load(ref, options)
    if ((await inspect()).etag !== etag) throw changed()
  }
}

export async function processingSource(job: ProcessingJob) {
  const raw = await readFile(metadata(job.id), 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  })
  if (raw === null) return null
  const ref = reference.parse(JSON.parse(raw))
  return { file: await load(ref, job), etag: ref.etag, leaseExpiresAt: job.leaseExpiresAt }
}

export async function serveProviderInput(res: Response, options: { job: ProcessingJob; signal: AbortSignal; check: () => Promise<unknown> }) {
  const { job, signal, check } = options
  const source = await processingSource(job)
  if (!source) return false
  const checkSource = async () => { await check(); if (!await processingSource(job)) throw changed() }
  if (await offerInput(res, { ...source, check: checkSource })) return true
  const { file, etag } = source
  const stream = await openSource(file, { etag, total: file.sizeBytes, length: file.sizeBytes, signal })
  try {
    await checkSource()
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.sizeBytes), 'Cache-Control': 'private, no-store' })
    await pipeline(stream.body, res, { signal })
    return true
  } finally {
    stream.close()
  }
}

// WHY: Older staged jobs lack source metadata; the durable rendition job is their authority.
async function queuedRendition(job: ProcessingJob, kind: 'image' | 'video') {
  const params = z.object({ renditionVersion: z.string().regex(renditionVersionPattern) }).safeParse(job.params)
  const root = renditionRoot()
  if (!params.success || root === undefined) throw changed()
  const queued = await loadJob(jobDirectory(root, { kind, version: params.data.renditionVersion }))
  if (!queued || queued.kind !== kind || queued.version !== params.data.renditionVersion || queued.userId !== job.userId) throw changed()
  return queued
}

async function assertStagedFrameAllowed(job: ProcessingJob): Promise<void> {
  const params = z.object({ sourceId: z.string().min(1), sourceVersion: z.string().length(VERSION_LENGTH) }).safeParse(job.params)
  if (!params.success) throw changed()
  const file = await prisma.file.findFirst({ where: { id: params.data.sourceId, userId: job.userId, status: 'active', deletedAt: null },
    include: { connectedAccount: true } })
  if (!file || file.sizeBytes !== job.inputBytes || sourceVersion(file) !== params.data.sourceVersion ||
      file.connectedAccount.status !== 'connected' || file.connectedAccount.userId !== job.userId) throw changed()
  await assertLegacyPreviewAllowed(file)
}

export async function assertStagedRenditionAllowed(job: ProcessingJob): Promise<void> {
  if (!recoveryRestrictionsEnabled()) return
  if (job.task === 'video.frame') return await assertStagedFrameAllowed(job)
  const kind = job.task === 'image.rendition' ? 'image' : job.task === 'video.rendition' ? 'video' : undefined
  if (kind === undefined) return
  const queued = await queuedRendition(job, kind)
  const file = await prisma.file.findFirst({ where: { id: queued.fileId, userId: job.userId }, include: { connectedAccount: true } })
  if (!current(file, queued) || file.sizeBytes !== job.inputBytes) throw changed()
  await assertLegacyPreviewAllowed(file)
}
