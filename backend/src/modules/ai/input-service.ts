import { captureProviderProof } from './preview-proof.js'
import { canonicalSourceVersion, getCanonicalPreview, putCanonicalPreview } from './canonical-preview.js'
import { parseFrameSamples } from './frame-samples.js'
import type { SelectedFrame } from './frame-selection.js'
import { timingSafeEqual } from 'node:crypto'
import {
  type AiJob,
  type ConnectedAccount,
  type File,
  Prisma,
  type RegisteredWorker,
} from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import {
  frameDigest,
  inputRendition,
  MAX_INPUT_FRAMES,
  MAX_PREVIEW_BYTES,
} from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { createVisualFrames } from './still-preview.js'
import { permitsExecution } from './tasks.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { isBuiltinAiWorker } from './routing.js'

type PreviewFile = File & { connectedAccount: ConnectedAccount }
type LeaseWorker = RegisteredWorker & { user: { status: string; role: string } }
type LeaseSnapshot = { job: Omit<AiJob, 'result'>; file: PreviewFile; worker: LeaseWorker | null }

async function loadLease(jobId: string): Promise<LeaseSnapshot | null> {
  const row = await prisma.aiJob.findFirst({
    where: { id: jobId },
    omit: { result: true },
    include: {
      file: { include: { connectedAccount: true } },
      worker: { include: { user: { select: { status: true, role: true } } } },
    },
  })
  if (!row) return null
  const { file, worker, ...job } = row
  return { job, file, worker }
}

function hashesEqual(stored: string, presented: string): boolean {
  const expected = Buffer.from(stored, 'utf8')
  const supplied = Buffer.from(presented, 'utf8')
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

/* WHY: Strict (case-sensitive) re-checks: MySQL collations may compare loosely,
 * so equality here is enforced in JS against the freshly loaded row. */
function isAuthorizedWorker(current: LeaseWorker, worker: RegisteredWorker): boolean {
  return (
    current.id === worker.id &&
    current.userId === worker.userId &&
    current.status === 'active' &&
    current.processingGrants == null && current.compressionGrants == null &&
    current.user.status === 'active' &&
    current.user.role === 'admin'
  )
}

function hasLiveToken(
  token: { hash: string | null; expiresAt: Date | null },
  now: Date,
): token is { hash: string; expiresAt: Date } {
  return (
    token.hash != null &&
    token.hash !== '' &&
    token.expiresAt != null &&
    !(token.expiresAt.getTime() <= now.getTime())
  )
}

function sessionsMatch(
  { current, worker }: { current: LeaseWorker; worker: RegisteredWorker },
  now: Date,
): boolean {
  const stored = { hash: current.sessionHash, expiresAt: current.sessionExpiresAt }
  const presented = { hash: worker.sessionHash, expiresAt: worker.sessionExpiresAt }
  return (
    hasLiveToken(stored, now) &&
    hasLiveToken(presented, now) &&
    hashesEqual(stored.hash, presented.hash)
  )
}

function filePermitsPreview({
  file,
  job,
  worker,
}: LeaseSnapshot & { worker: LeaseWorker }): boolean {
  return (
    file.connectedAccount.userId === job.userId &&
    file.connectedAccount.status === 'connected' &&
    file.id === job.fileId &&
    file.userId === job.userId &&
    file.status === 'active' &&
    mediaAllowsTask(file.mimeType, job.task) &&
    (!isVideo(file.mimeType) || (job.videoFaceConsent && worker.managedKey !== 'cloud'))
  )
}

type LeaseRequest = { worker: RegisteredWorker; leaseHash: string; now: Date }

function isAssignedLease(job: LeaseSnapshot['job'], worker: RegisteredWorker): boolean {
  return (
    job.status === 'leased' &&
    !job.automaticRevoked &&
    job.workerId === worker.id &&
    job.userId === worker.userId
  )
}

function leaseIsLive(
  snapshot: LeaseSnapshot | null,
  { worker, leaseHash, now }: LeaseRequest,
): snapshot is LeaseSnapshot {
  if (!snapshot?.worker) return false
  const { job, worker: current } = snapshot
  const token = { hash: job.leaseHash, expiresAt: job.leaseExpiresAt }
  return (
    isAssignedLease(job, worker) &&
    allowsExecutor(isBuiltinAiWorker(current)) &&
    isAuthorizedWorker(current, worker) &&
    permitsExecution(current, job) &&
    hasLiveToken(token, now) &&
    hashesEqual(token.hash, leaseHash) &&
    sessionsMatch({ current, worker }, now) &&
    filePermitsPreview({ ...snapshot, worker: current })
  )
}

function sameFileVersion(before: PreviewFile, after: PreviewFile): boolean {
  return (
    before.id === after.id &&
    before.userId === after.userId &&
    before.connectedAccountId === after.connectedAccountId &&
    before.provider === after.provider &&
    before.providerFileId === after.providerFileId &&
    before.checksum === after.checksum &&
    before.compressedVersion === after.compressedVersion &&
    before.mimeType.toLowerCase() === after.mimeType.toLowerCase() &&
    String(before.sizeBytes) === String(after.sizeBytes) &&
    before.updatedAt.getTime() === after.updatedAt.getTime()
  )
}

const WEBP_FOURCC_OFFSET = 8
const WEBP_HEADER_BYTES = 12

function isWebP(data: Buffer): boolean {
  return (
    data.length >= WEBP_HEADER_BYTES &&
    data.toString('latin1', 0, 'RIFF'.length) === 'RIFF' &&
    data.toString('latin1', WEBP_FOURCC_OFFSET, WEBP_HEADER_BYTES) === 'WEBP'
  )
}

type RenderRequest = {
  worker: RegisteredWorker
  id: string
  leaseHash: string
  signal: AbortSignal
}

async function faceFrames({ job, file }: LeaseSnapshot, proof: string): Promise<SelectedFrame[] | null> {
  if (job.task !== 'face.analysis') return null
  const samples = parseFrameSamples(job.frameDigests)
  if (!samples.length) return null
  const frames: SelectedFrame[] = []
  for (const sample of samples) {
    const encoded = await getCanonicalPreview(prisma, {
      userId: file.userId, fileId: file.id, sourceVersion: canonicalSourceVersion(file), proof, digest: sample.digest,
    })
    if (!encoded) return null
    frames.push({ encoded, timestampMs: sample.timestampMs })
  }
  return frames
}

async function bindFrames(
  snapshot: LeaseSnapshot,
  { worker, id, leaseHash, signal }: RenderRequest,
) {
  const { file, job } = snapshot
  const proof = job.task === 'face.analysis' ? await captureProviderProof(file, signal) : null
  const cached = proof === null ? null : await faceFrames(snapshot, proof)
  if (cached) return cached
  const { edge } = inputRendition(job.task)

  return await createVisualFrames({
    file,
    task: job.task,
    edge,
    signal,
    singleFrame: worker.managedKey === 'cloud',
    authorize: async () => {
      const current = await loadLease(id)
      return leaseIsLive(current, { worker, leaseHash, now: new Date() }) &&
        sameJob(job, current.job) && sameFileVersion(file, current.file)
    },
  })
    .then(async (frames) => {
      if (signal.aborted) return null
      if (
        !frames.length ||
        frames.length > MAX_INPUT_FRAMES ||
        frames.some((frame) => frame.encoded.length > MAX_PREVIEW_BYTES || !isWebP(frame.encoded))
      ) {
        throw new HttpError(HTTP.BAD_GATEWAY, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
      }
      /* WHY: Bind the ordered canvases to this attempt. A second fetch by a different
       * replica cannot replace the basis for coordinates mid-lease. */
      const frameDigests = frames.map((frame) => ({
        digest: frameDigest(frame.encoded),
        timestampMs: frame.timestampMs,
      }))
      const bound = await prisma.aiJob.updateMany({
        where: {
          id,
          workerId: worker.id,
          status: 'leased',
          leaseHash,
          attempt: job.attempt,
          leaseExpiresAt: { gt: new Date() },
          automaticRevoked: false,
          OR: [
            { frameDigests: { equals: Prisma.DbNull } },
            { frameDigests: { equals: frameDigests } },
          ],
        },
        data: { frameDigests },
      })
      if (bound.count !== 1) return null
      if (proof !== null) {
        if (await captureProviderProof(file, signal) !== proof) return null
        for (const { encoded } of frames) {
          signal.throwIfAborted()
          const stored = await putCanonicalPreview(prisma, {
            userId: file.userId, fileId: file.id, sourceVersion: canonicalSourceVersion(file),
            jobId: id, leaseHash, proof, digest: frameDigest(encoded), bytes: encoded,
          })
          if (!stored) return null
        }
      }
      return frames
    })
    .catch((error: unknown) => ({ error }))
}

function sameJob(before: LeaseSnapshot['job'], after: LeaseSnapshot['job']): boolean {
  return (
    before.id === after.id &&
    before.attempt === after.attempt &&
    before.task === after.task &&
    before.modelId === after.modelId &&
    before.modelRevision === after.modelRevision &&
    before.executionModelId === after.executionModelId &&
    before.executionModelRevision === after.executionModelRevision
  )
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

export async function leasedFrames({ worker, id, leaseHash, signal }: RenderRequest) {
  const before = await loadLease(id)
  if (!leaseIsLive(before, { worker, leaseHash, now: new Date() })) return null
  if (isAborted(signal)) return
  const rendered = await bindFrames(before, { worker, id, leaseHash, signal })
  if (isAborted(signal)) return
  const after = await loadLease(id)
  if (
    !leaseIsLive(after, { worker, leaseHash, now: new Date() }) ||
    !sameFileVersion(before.file, after.file) ||
    !sameJob(before.job, after.job)
  ) {
    return null
  }
  if (isAborted(signal)) return
  if (rendered && 'error' in rendered) throw rendered.error
  return rendered
}
