import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { recoveryDeliveryEnabled, recoveryRestrictionsEnabled } from '../../config/recovery.js'
import { recoveryPublication } from '../recovery/publication.js'
import { browserGrants, type BrowserArtifact } from '../s3/browser-artifacts.js'
import { overrideArtifact, thumbnailArtifact } from './artifact.js'
import { profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { recoveredPin } from './recovered-input.js'
import { activeThumbnailOverride, sourceVersion, thumbnailSourceSelect, thumbnailVersion } from './version.js'

const maxItems = 40
const maxIdLength = 36
export const thumbnailBatchSchema = z.strictObject({
  items: z.array(z.strictObject({
    id: z.string().min(1).max(maxIdLength).regex(/^[a-zA-Z0-9_-]+$/),
    version: z.string().regex(/^[a-f0-9]{64}$|^[a-f0-9]{64}\.[a-f0-9]{64}$/).optional(),
    known: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })).min(1).max(maxItems),
})
type RequestItem = z.infer<typeof thumbnailBatchSchema>['items'][number]
const fileFields = { ...thumbnailSourceSelect, contentSha256: true,
  thumbnailOverride: { select: { version: true, thumbnailReceipt: true } } } as const
type Source = Prisma.FileGetPayload<{ select: typeof fileFields }>
const presentationFields = { fileId: true, sourceVersion: true, sourceSha256: true, previewRestricted: true,
  status: true, outcome: true, reasonCode: true, artifactKey: true, outputMime: true,
  outputBytes: true, outputDigest: true, coverageSummary: true } as const
type Presentation = Prisma.MediaRecoveryJobGetPayload<{ select: typeof presentationFields }>

function restricts(row: Presentation, file: Source) {
  if (row.previewRestricted) return true
  if (row.sourceSha256 === null || row.sourceSha256 !== file.contentSha256) return false
  if (row.status === 'READY') return row.outcome === 'REPAIRED' || row.outcome === 'PARTIAL'
  return row.status === 'UNAVAILABLE' && row.outcome === 'UNAVAILABLE' && row.reasonCode === 'AMBIGUOUS_PRESENTATION'
}

function presentationFor(file: Source, rows: Presentation[]) {
  const source = sourceVersion(file)
  const matches = rows.filter(row => row.fileId === file.id && row.sourceVersion === source)
  const ready = matches.find(row => row.status === 'READY' && row.artifactKey !== null && row.sourceSha256 !== null &&
    row.sourceSha256 === file.contentSha256 && ['NORMAL', 'REPAIRED', 'PARTIAL'].includes(row.outcome ?? ''))
  const output = ready && recoveryDeliveryEnabled() ? recoveryPublication(ready) : undefined
  const version = thumbnailVersion(file)
  if (!matches.some(row => restricts(row, file))) return { version, pin: null, output }
  if (!output || output.outcome === 'NORMAL' || output.outputMime !== file.mimeType) return
  return { version: `${version}.${output.artifactKey}`, pin: `recovery:${output.artifactKey}:${output.outputDigest}`, output }
}

async function publications(db: Prisma.TransactionClient, { userId, sessionId, items }: { userId: string; sessionId: string; items: RequestItem[] }) {
  const files = await db.file.findMany({
    where: { id: { in: items.map(item => item.id) }, userId, provider: 's3', status: 'active', deletedAt: null,
      pendingSha256: null, user: { status: 'active', sessions: { some: { id: sessionId, revokedAt: null,
        expiresAt: { gt: new Date() } } } }, connectedAccount: { userId, provider: 's3', status: 'connected',
        s3StorageConfig: { userId, status: 'active' } } }, select: fileFields,
  })
  const sources = files.map(file => ({ fileId: file.id, sourceVersion: sourceVersion(file) }))
  const presentations = recoveryRestrictionsEnabled() ? await db.mediaRecoveryJob.findMany({
    where: { userId, OR: sources }, select: presentationFields,
    orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }],
  }) : []
  const jobs = await db.mediaJob.findMany({
    where: { userId, OR: sources, status: 'completed', outputKey: { not: null },
      task: { in: ['image.thumbnail', 'video.thumbnail'] } },
    select: { id: true, fileId: true, task: true, sourceVersion: true, sourceEtag: true, outputKey: true,
      profileVersion: true, outputBytes: true }, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
  })
  return { files, presentations, jobs }
}

type Publications = Awaited<ReturnType<typeof publications>>
function receiptFor(file: Source, { jobs, pin }: { jobs: Publications['jobs']; pin: string | null }) {
  const override = activeThumbnailOverride(file)
  if (pin === null && override !== undefined) {
    return file.thumbnailOverride?.version === override ? overrideArtifact('thumbnail', file.thumbnailOverride.thumbnailReceipt) : null
  }
  const task = taskFor(file.mimeType)
  const source = sourceVersion(file)
  const matches = jobs.filter(job => job.fileId === file.id && job.task === task && job.sourceVersion === source && thumbnailArtifact(job) !== null)
  const job = matches.find(row => row.profileVersion === profileVersion) ?? matches.at(0)
  if (!job || (recoveredPin(job.sourceEtag) ? job.sourceEtag !== pin : pin !== null)) return null
  return thumbnailArtifact(job)
}

function candidate({ files, presentations, jobs }: Publications, item: RequestItem) {
  const file = files.find(source => source.id === item.id)
  if (!file) return
  const presentation = presentationFor(file, presentations)
  if (!presentation) return
  const { version, output, pin } = presentation
  if (item.version !== undefined && item.version !== version && item.version !== thumbnailVersion(file)) return { stale: true }
  const receipt = receiptFor(file, { jobs, pin })
  if (!receipt) return { version }
  const revision = createHash('sha256').update(JSON.stringify([version, file.contentSha256,
    output?.outcome, output?.artifactKey, output?.outputDigest, receipt.key, receipt.digest, receipt.bytes])).digest('hex')
  return { version, revision, artifact: { file, receipt, cached: item.known === revision } }
}

// WHY: Read permissions, recovery restrictions, publication and proof from one database snapshot.
// WHY: This path never contacts storage. A slow or missing object can only delay its own tile.
export async function authorizeThumbnails({ id: userId, sessionId }: { id: string; sessionId: string }, items: RequestItem[]) {
  return await prisma.$transaction(async db => {
    const rows = await publications(db, { userId, sessionId, items })
    const choices = items.map(item => ({ id: item.id, choice: candidate(rows, item) }))
    const artifacts: BrowserArtifact[] = choices.flatMap(({ choice }) => choice?.artifact ? [choice.artifact] : [])
    const grants = await browserGrants(db, artifacts)
    return choices.map(({ id, choice }) => {
      if (!choice) return { id, state: 'denied' }
      if (choice.stale) return { id, state: 'denied', stale: true }
      const { artifact, revision, version } = choice
      const grant = artifact && grants.get(artifact)
      if (!grant) return { id, state: 'resolve', version }
      const { bytes, digest } = artifact.receipt
      return { id, state: 'ready', version, revision, bytes, digest, ...grant }
    })
  }, { isolationLevel: 'RepeatableRead' })
}
