import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { browserGrants } from '../s3/browser-artifacts.js'
import { maxBatch, revisionSchema, type Cover, type Resolver, type Scope, type Target } from '../thumbnail-replicas/contract.js'
import { hintReplica, localAvailable, readsEnabled } from '../thumbnail-replicas/service.js'
import { overrideArtifact, thumbnailArtifact } from './artifact.js'
import { profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { activeThumbnailOverride, sourceVersion, thumbnailSourceSelect, thumbnailVersion } from './version.js'

const maxIdLength = 36
const idSchema = z.string().min(1).max(maxIdLength).regex(/^[a-zA-Z0-9_-]+$/)
const versionSchema = z.string().regex(/^[a-f0-9]{64}$|^[a-f0-9]{64}\.[a-f0-9]{64}$/)
export const thumbnailBatchSchema = z.strictObject({
  items: z.array(z.strictObject({
    id: idSchema, version: versionSchema.optional(), known: revisionSchema.optional(),
  })).min(1).max(maxBatch),
})
export const thumbnailBytesSchema = z.strictObject({
  items: z.array(z.strictObject({
    id: idSchema, version: versionSchema, revision: revisionSchema,
  })).min(1).max(maxBatch),
})
type RequestItem = z.infer<typeof thumbnailBatchSchema>['items'][number]
const fileFields = { ...thumbnailSourceSelect, contentSha256: true, pendingSha256: true,
  thumbnailOverride: { select: { version: true, thumbnailReceipt: true } } } as const
type Source = Prisma.FileGetPayload<{ select: typeof fileFields }>
async function publications(db: Prisma.TransactionClient, { userId, sessionId, items }: Scope & { items: RequestItem[] }) {
  const files = await db.file.findMany({
    where: { id: { in: items.map(item => item.id) }, userId, provider: 's3', status: 'active', deletedAt: null,
      user: { status: 'active', ...(sessionId === undefined ? {} : { sessions: { some: { id: sessionId, revokedAt: null,
        expiresAt: { gt: new Date() } } } }) }, connectedAccount: { userId, provider: 's3', status: 'connected',
        s3StorageConfig: { userId, status: 'active' } } }, select: fileFields,
  })
  const sources = files.map(file => ({ fileId: file.id, sourceVersion: sourceVersion(file) }))
  const jobs = await db.mediaJob.findMany({
    where: { userId, OR: sources, status: 'completed', outputKey: { not: null },
      task: { in: ['image.thumbnail', 'video.thumbnail'] } },
    select: { id: true, fileId: true, task: true, sourceVersion: true, sourceEtag: true, outputKey: true,
      profileVersion: true, outputBytes: true }, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
  })
  return { files, jobs }
}

type Publications = Awaited<ReturnType<typeof publications>>
function receiptFor(file: Source, jobs: Publications['jobs']) {
  const override = activeThumbnailOverride(file)
  if (override !== undefined) {
    return file.thumbnailOverride?.version === override ? overrideArtifact('thumbnail', file.thumbnailOverride.thumbnailReceipt) : null
  }
  const task = taskFor(file.mimeType)
  const source = sourceVersion(file)
  const matches = jobs.filter(job => job.fileId === file.id && job.task === task && job.sourceVersion === source && thumbnailArtifact(job) !== null)
  const job = matches.find(row => row.profileVersion === profileVersion) ?? matches.at(0)
  if (!job) return null
  return thumbnailArtifact(job)
}

// WHY: The source version gates authorization; the cache revision identifies the approved WebP.
function publicationRevision({ file, receipt }: { file: Source; receipt: { digest: string; bytes: number } }) {
  return createHash('sha256').update(JSON.stringify([file.userId, file.id, activeThumbnailOverride(file) ?? null,
    receipt.digest, receipt.bytes])).digest('hex')
}

function candidate({ files, jobs }: Publications, item: RequestItem) {
  const file = files.find(source => source.id === item.id)
  if (!file) return
  const version = thumbnailVersion(file)
  if (item.version !== undefined && item.version !== version) return { stale: true }
  if (file.pendingSha256 != null) return { version, pending: true }
  const receipt = receiptFor(file, jobs)
  if (!receipt) return { version }
  const revision = publicationRevision({ file, receipt })
  const task: Cover['task'] | null = activeThumbnailOverride(file) !== undefined ? 'video.frame' : taskFor(file.mimeType)
  return { version, revision, task, artifact: { file, receipt, cached: item.known === revision } }
}

function prepareChoice({ choice, target, proofOnly }: { choice: ReturnType<typeof candidate>; target: Target; proofOnly: boolean }) {
  const cover: Cover | undefined = choice?.artifact && choice.task !== null
    ? { target, revision: choice.revision, artifact: choice.artifact, task: choice.task } : undefined
  const local = !!cover && localAvailable(cover)
  if (choice?.artifact) choice.artifact.cached ||= proofOnly || local
  return { choice, cover, local }
}

async function resolveChoices(db: Prisma.TransactionClient, { scope, items, proofOnly }: { scope: Scope; items: RequestItem[]; proofOnly: boolean }) {
  const rows = await publications(db, { ...scope, items })
  const choices = items.map(item => prepareChoice({ choice: candidate(rows, item), target: { userId: scope.userId, kind: 'gallery', id: item.id }, proofOnly }))
  const grants = await browserGrants(db, choices.flatMap(({ choice }) => choice?.artifact ? [choice.artifact] : []))
  return choices.map(entry => ({ ...entry, grant: entry.choice?.artifact && grants.get(entry.choice.artifact) }))
}

export const resolveGalleryCovers: Resolver = async ({ db, scope, targets }) => {
  const eligible = targets.filter(target => target.kind === 'gallery' && target.userId === scope.userId && target.frame === undefined && target.ignored === undefined)
  if (!eligible.length) return targets.map(() => undefined)
  const entries = await resolveChoices(db, { scope, items: eligible.map(({ id }) => ({ id })), proofOnly: true })
  let index = 0
  return targets.map(target => {
    if (!eligible.includes(target)) return undefined
    const entry = entries[index++]
    return entry.grant ? entry.cover : undefined
  })
}

export async function galleryResidentGrants(scope: Scope, ids: string[]) {
  if (!readsEnabled('gallery') || ids.length === 0) return []
  const items = [...new Set(ids)].slice(0, maxBatch).map(id => ({ id }))
  return await prisma.$transaction(async db => {
    const entries = await resolveChoices(db, { scope, items, proofOnly: true })
    return entries.flatMap(({ cover, choice, local, grant }) => {
      if (!cover || choice?.version === undefined || !local || !grant) return []
      const { bytes, digest } = cover.artifact.receipt
      return [{ id: cover.target.id, state: 'ready' as const, version: choice.version, revision: cover.revision,
        bytes, digest, local: true as const }]
    })
  }, { isolationLevel: 'RepeatableRead' })
}

export async function resolveRequestedGallery(scope: Scope, items: { id: string; version: string; revision: string }[]) {
  return await prisma.$transaction(async db => {
    const entries = await resolveChoices(db, { scope, items: items.map(({ id }) => ({ id })), proofOnly: true })
    return entries.map(({ cover, choice, grant }, index) =>
      grant && cover && choice?.version === items.at(index)?.version && cover.revision === items.at(index)?.revision ? cover : undefined)
  }, { isolationLevel: 'RepeatableRead' })
}

export async function resolveCurrentGallery(scope: Scope, id: string) {
  return await prisma.$transaction(async db => {
    const [entry] = await resolveChoices(db, { scope, items: [{ id }], proofOnly: true })
    return entry.grant && entry.cover && entry.choice?.version !== undefined
      ? { cover: entry.cover, version: entry.choice.version } : undefined
  }, { isolationLevel: 'RepeatableRead' })
}

// WHY: Read permissions, publication and proof from one database snapshot.
// WHY: This path never contacts storage. A slow or missing object can only delay its own tile.
export async function authorizeThumbnails({ id: userId, sessionId }: { id: string; sessionId: string }, items: RequestItem[]) {
  return await prisma.$transaction(async db => {
    const entries = await resolveChoices(db, { scope: { userId, sessionId }, items, proofOnly: false })
    return entries.map(({ choice, cover, local, grant }, index) => {
      const id = items.at(index)?.id
      if (id === undefined) throw new Error('Invalid thumbnail request index')
      if (!choice) return { id, state: 'denied' }
      if (choice.stale) return { id, state: 'denied', stale: true }
      if ('pending' in choice && choice.pending) return { id, state: 'resolve', version: choice.version }
      if (!local) hintReplica({ userId, kind: 'gallery', id })
      if (!grant || !cover) return { id, state: 'resolve', version: choice.version }
      const { bytes, digest } = cover.artifact.receipt
      if (local) return { id, state: 'ready', version: choice.version, revision: cover.revision, bytes, digest, local: true }
      return { id, state: 'ready', version: choice.version, revision: cover.revision, bytes, digest, ...grant }
    })
  }, { isolationLevel: 'RepeatableRead' })
}
