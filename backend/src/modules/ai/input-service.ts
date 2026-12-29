import { coalesceFlight, type Flight } from './canvas-flight.js'
import { captureProviderProof } from './preview-proof.js'
import { canonicalSourceVersion, getPublishedCanonicalPreview, putCanonicalPreviews } from './canonical-preview.js'
import { parseFrameSamplesForProfile } from './frame-samples.js'
import type { SelectedFrame } from './frame-selection.js'
import { withinBudgets } from './frame-wire.js'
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
import { getProfile, type ProfileSpec } from './profiles.js'
import { resultSourceVersion } from './result-source.js'
import { createVisualFrames } from './still-preview.js'
import { isModelAgnostic, permitsExecution } from './tasks.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { isBuiltinAiWorker } from './routing.js'
import { requiresRecoveryPresentation } from '../recovery/restrictions.js'

type PreviewFile = File & { connectedAccount: ConnectedAccount }
type LeaseWorker = RegisteredWorker & { user: { status: string; role: string } }
type LeaseSnapshot = { job: AiJob; file: PreviewFile; worker: LeaseWorker | null; profile?: ProfileSpec }

function matchesLeasedProfile(job: AiJob, profile: ProfileSpec | undefined): profile is ProfileSpec {
  return profile?.task === job.task && profile.modelId === job.modelId && profile.modelRevision === job.modelRevision
}

async function loadLease(jobId: string): Promise<LeaseSnapshot | null> {
  const row = await prisma.aiJob.findFirst({
    where: { id: jobId },
    include: {
      file: { include: { connectedAccount: true } },
      worker: { include: { user: { select: { status: true, role: true } } } },
    },
  })
  if (!row) return null
  const { file, worker, ...job } = row
  if (job.profileId === null) return isModelAgnostic(job.task) ? { job, file, worker } : null
  const profile = getProfile(job.profileId)
  if (!matchesLeasedProfile(job, profile)) return null
  const scope = await prisma.aiOwnerProfile.findFirst({ where: {
    userId: job.userId, profileId: job.profileId, disposition: 'available', scopeEpoch: job.scopeEpoch ?? -1,
  }, select: { profileId: true } })
  return scope ? { job, file, worker, profile } : null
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

type AssignedSnapshot = LeaseSnapshot & { worker: LeaseWorker }

function allowsPreviewMedia({ file, job, worker, profile }: AssignedSnapshot): boolean {
  if (worker.managedKey === 'cloud' && profile?.sampling === 'face-adaptive-v2') return false
  return mediaAllowsTask(file.mimeType, job.task) && (!isVideo(file.mimeType) ||
    (profile?.video === true && job.videoFaceConsent && worker.managedKey !== 'cloud'))
}

function filePermitsPreview(snapshot: AssignedSnapshot): boolean {
  const { file, job } = snapshot
  return (
    file.connectedAccount.userId === job.userId &&
    file.connectedAccount.status === 'connected' &&
    file.id === job.fileId &&
    file.userId === job.userId &&
    file.status === 'active' &&
    file.deletedAt == null &&
    job.sourceVersion === resultSourceVersion(file) &&
    allowsPreviewMedia(snapshot)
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
  return resultSourceVersion(before) === resultSourceVersion(after)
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

async function faceFrames({ job, file, profile }: LeaseSnapshot): Promise<SelectedFrame[] | null> {
  if (job.task !== 'face.analysis') return null
  const samples = parseFrameSamplesForProfile(job.frameDigests, profile)
  if (!samples.length) return null
  const frames: SelectedFrame[] = []
  for (const sample of samples) {
    const encoded = await getPublishedCanonicalPreview(prisma, {
      userId: file.userId, fileId: file.id, digest: sample.digest,
    })
    if (!encoded) return null
    frames.push({ encoded, timestampMs: sample.timestampMs })
    assertBoundedFrames(frames, profile?.maxFrames ?? MAX_INPUT_FRAMES)
  }
  return frames
}

async function bindFrames(
  snapshot: LeaseSnapshot,
  { worker, id, leaseHash, signal, beginCommit }: RenderRequest & { beginCommit: () => void },
) {
  const { file, job, profile } = snapshot
  const cached = await faceFrames(snapshot)
  if (cached !== null) return cached
  const proof = job.task === 'face.analysis' ? await captureProviderProof(file, signal) : null
  const { edge, adaptiveFace } = inputRendition(job.task, profile)
  const limit = profile?.maxFrames ?? MAX_INPUT_FRAMES

  return await createVisualFrames({
    file,
    task: job.task,
    edge,
    adaptiveFace,
    signal,
    singleFrame: worker.managedKey === 'cloud' || profile?.sampling === 'single-v1',
    authorize: () => canContinueRendering(snapshot, { worker, id, leaseHash, signal }),
  })
    .then(async (rendered) => {
      if (signal.aborted) return null
      assertBoundedFrames(rendered, adaptiveFace ? limit : MAX_INPUT_FRAMES)
      const frames = adaptiveFace ? rendered : rendered.slice(0, limit)
      if (proof !== null && await captureProviderProof(file, signal) !== proof) return null
      if (!await canContinueRendering(snapshot, { worker, id, leaseHash, signal })) return null
      beginCommit()
      const bind = bindFaceInput({ job, frames }, { id, worker, leaseHash })
      return await persistBoundInput({ file, frames, bind, proof, face: job.task === 'face.analysis' }, { id, leaseHash }) ? frames : null
    })
    .catch((error: unknown) => ({ error }))
}

async function canContinueRendering({ job, file }: LeaseSnapshot, { worker, id, leaseHash }: RenderRequest) {
  const current = await loadLease(id)
  return leaseIsLive(current, { worker, leaseHash, now: new Date() }) &&
    sameJob(job, current.job) && sameFileVersion(file, current.file) &&
    !await requiresRecoveryPresentation(current.file)
}

function assertBoundedFrames(frames: SelectedFrame[], limit: number) {
  if (frames.length === 0 || frames.length > limit || !withinBudgets(frames) ||
    frames.some(({ encoded, timestampMs }, index) => encoded.length > MAX_PREVIEW_BYTES || !isWebP(encoded) ||
      !Number.isSafeInteger(timestampMs) || timestampMs < 0 || (index > 0 && timestampMs < frames[index - 1].timestampMs))) {
    throw new HttpError(HTTP.BAD_GATEWAY, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
  }
}

// WHY: A concurrent input fetch cannot replace the coordinate basis for the same attempt.
function bindFaceInput({ job, frames }: { job: AiJob; frames: SelectedFrame[] }, { id, worker, leaseHash }: Pick<RenderRequest, 'id' | 'worker' | 'leaseHash'>) {
  const frameDigests = frames.map(({ encoded, timestampMs }) => ({ digest: frameDigest(encoded), timestampMs }))
  return async (tx: Pick<Prisma.TransactionClient, 'aiJob'>) => (await tx.aiJob.updateMany({
    where: {
      id,
      workerId: worker.id,
      status: 'leased',
      leaseHash,
      attempt: job.attempt,
      sourceVersion: job.sourceVersion,
      scopeEpoch: job.scopeEpoch,
      leaseExpiresAt: { gt: new Date() },
      automaticRevoked: false,
      OR: [
        { frameDigests: { equals: Prisma.DbNull } },
        { frameDigests: { equals: frameDigests } },
      ],
    },
    data: { frameDigests },
  })).count === 1
}

type BoundInput = { file: PreviewFile; frames: SelectedFrame[]; bind: ReturnType<typeof bindFaceInput>; proof: string | null; face: boolean }

async function persistBoundInput({ file, frames, bind, proof, face }: BoundInput, { id, leaseHash }: Pick<RenderRequest, 'id' | 'leaseHash'>): Promise<boolean> {
  if (!face) return await bind(prisma)
  return await putCanonicalPreviews(prisma, {
    userId: file.userId, fileId: file.id, sourceVersion: canonicalSourceVersion(file),
    jobId: id, leaseHash, proof: proof ?? 'lease-canvas-v1', bind,
    frames: frames.map(({ encoded }) => ({ digest: frameDigest(encoded), bytes: encoded })),
  })
}

function sameJob(before: LeaseSnapshot['job'], after: LeaseSnapshot['job']): boolean {
  return (
    before.id === after.id &&
    before.attempt === after.attempt &&
    before.task === after.task &&
    before.modelId === after.modelId &&
    before.modelRevision === after.modelRevision &&
    before.profileId === after.profileId &&
    before.scopeEpoch === after.scopeEpoch &&
    before.sourceVersion === after.sourceVersion &&
    before.executionModelId === after.executionModelId &&
    before.executionModelRevision === after.executionModelRevision
  )
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

const inputFlights = new Map<string, Flight<Awaited<ReturnType<typeof bindFrames>>>>()
const MAX_INPUT_FLIGHTS = 32

async function sharedInput(before: LeaseSnapshot, request: RenderRequest) {
  const { worker, id, leaseHash, signal } = request
  const key = JSON.stringify([id, before.job.attempt, before.job.sourceVersion, leaseHash])
  try {
    return await coalesceFlight({
      map: inputFlights, key, limit: MAX_INPUT_FLIGHTS, callerSignal: signal,
      overflow: () => new HttpError(HTTP.TOO_MANY_REQUESTS, 'AI_INPUT_BUSY', 'Retry preview later.'),
      produce: async (workSignal, beginCommit) => {
        const current = await loadLease(id)
        if (!leaseIsLive(current, { worker, leaseHash, now: new Date() }) || !sameJob(before.job, current.job) ||
          await requiresRecoveryPresentation(current.file)) return null
        return await bindFrames(current, { ...request, signal: workSignal, beginCommit })
      },
    })
  } catch (error) {
    if (!isAborted(signal)) throw error
  }
}

async function previewLeaseIsLive(snapshot: LeaseSnapshot | null, { request, signal }: { request: LeaseRequest; signal: AbortSignal }): Promise<boolean> {
  return !isAborted(signal) && leaseIsLive(snapshot, request) && !await requiresRecoveryPresentation(snapshot.file)
}

function samePreviewLease(before: LeaseSnapshot, after: LeaseSnapshot): boolean {
  return sameFileVersion(before.file, after.file) && sameJob(before.job, after.job)
}

export async function leasedFrames({ worker, id, leaseHash, signal }: RenderRequest) {
  const before = await loadLease(id)
  if (!leaseIsLive(before, { worker, leaseHash, now: new Date() })) return null
  if (!await previewLeaseIsLive(before, { request: { worker, leaseHash, now: new Date() }, signal })) return null
  const rendered = await sharedInput(before, { worker, id, leaseHash, signal })
  if (isAborted(signal)) return
  const after = await loadLease(id)
  if (
    !leaseIsLive(after, { worker, leaseHash, now: new Date() }) ||
    !samePreviewLease(before, after)
  ) {
    return null
  }
  if (!await previewLeaseIsLive(after, { request: { worker, leaseHash, now: new Date() }, signal })) return null
  if (isAborted(signal)) return
  if (rendered && 'error' in rendered) throw rendered.error
  return rendered
}
