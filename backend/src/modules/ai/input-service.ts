import { coalesceFlight, type Flight } from './canvas-flight.js'
import { captureProviderProof } from './preview-proof.js'
import { getPublishedCanonicalPreview, putCanonicalPreviews } from './canonical-preview.js'
import { parseFrameSamplesForProfile, type FrameSample } from './frame-samples.js'
import { faceSamplingForJob, type PreviewFrame } from './still-preview-remote.js'
import { createVisualFrames } from './still-preview.js'
import { MAX_FACE_BINARY_BYTES } from './frame-wire.js'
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
  inputRendition, MAX_INPUT_FRAMES,
  MAX_PREVIEW_BYTES,
} from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { missingSourceAction } from './input-policy.js'
import { getProfile, type ProfileSpec } from './profiles.js'
import { preparedSourceProof } from './prepared-input-source.js'
import { invalidatePreparedInput, loadPreparedInput } from './prepared-input-store.js'
import { resultSourceVersion } from './result-source.js'
import { isModelAgnostic, permitsExecution } from './tasks.js'
import { assertOriginalPreviewAllowed, isPreviewPending } from '../verification/restrictions.js'
import { profileVersion } from '../media/profile.js'
import { sourceVersion, activeThumbnailOverride } from '../media/version.js'
import { thumbnailArtifact } from '../media/artifact.js'
import { enqueue, taskFor } from '../media/queue.js'
import { artifactNeedsRepair, signArtifactGet, verifyArtifactHead } from '../s3/direct-artifact.js'
import { provider } from '../compression/provider.js'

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
    current.status === 'active' && current.managedKey === null &&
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
  return mediaAllowsTask(file.mimeType, job.task) && (!isVideo(file.mimeType) ||
    (profile?.video === true && job.videoFaceConsent))
}

function filePermitsPreview(snapshot: AssignedSnapshot): boolean {
  const { file, job } = snapshot
  return (
    file.connectedAccount.userId === job.userId &&
    file.connectedAccount.status === 'connected' &&
    file.id === job.fileId &&
    file.userId === job.userId &&
    file.status === 'active' && file.provider === 's3' && file.pendingSha256 == null &&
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

type RenderRequest = {
  worker: RegisteredWorker
  id: string
  leaseHash: string
  signal: AbortSignal
}

function sameInstant(left: Date | null | undefined, right: Date | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return left === right
  return left.getTime() === right.getTime()
}

function sameJobExecution(before: LeaseSnapshot['job'], after: LeaseSnapshot['job']): boolean {
  return (
    before.id === after.id &&
    before.attempt === after.attempt &&
    before.task === after.task &&
    before.modelId === after.modelId &&
    before.modelRevision === after.modelRevision &&
    before.profileId === after.profileId &&
    before.scopeEpoch === after.scopeEpoch
  )
}

function sameJobSource(before: LeaseSnapshot['job'], after: LeaseSnapshot['job']): boolean {
  return (
    before.sourceVersion === after.sourceVersion &&
    before.executionModelId === after.executionModelId &&
    before.executionModelRevision === after.executionModelRevision &&
    sameInstant(before.createdAt, after.createdAt)
  )
}

function sameJob(before: LeaseSnapshot['job'], after: LeaseSnapshot['job']): boolean {
  return sameJobExecution(before, after) && sameJobSource(before, after)
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

async function previewLeaseIsLive(snapshot: LeaseSnapshot | null, { request, signal }: { request: LeaseRequest; signal: AbortSignal }): Promise<boolean> {
  return !isAborted(signal) && leaseIsLive(snapshot, request) && !await isPreviewPending(snapshot.file)
}

function samePreviewLease(before: LeaseSnapshot, after: LeaseSnapshot): boolean {
  return sameFileVersion(before.file, after.file) && sameJob(before.job, after.job) &&
    before.job.inputPreparationId === after.job.inputPreparationId
}

async function authorizedThumbnail({ file, job, profile }: LeaseSnapshot) {
  if (job.task === 'face.analysis' || ['image/gif', 'image/webp'].includes(file.mimeType)) return null
  if (inputRendition(job.task, profile).descriptor.rendition !== 'preview-384' || !file.mimeType.startsWith('image/') || file.provider !== 's3' ||
    activeThumbnailOverride(file) !== undefined) return null
  const task = taskFor(file.mimeType)
  if (!task) return null
  const where = { fileId: file.id, userId: file.userId, task, sourceVersion: sourceVersion(file), profileVersion, status: 'completed' }
  const thumbnail = await prisma.mediaJob.findFirst({ where, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }] })
  const artifact = thumbnailArtifact(thumbnail)
  if (thumbnail === null || artifact === null) return null
  return { where, thumbnail, artifact }
}

async function artifactLeaseStillValid({ before, request }: { before: LeaseSnapshot; request: RenderRequest }, selected: NonNullable<Awaited<ReturnType<typeof authorizedThumbnail>>>) {
  const after = await loadLease(request.id)
  if (!after || !await previewLeaseIsLive(after, { request: { worker: request.worker, leaseHash: request.leaseHash, now: new Date() }, signal: request.signal }) ||
    !samePreviewLease(before, after) || activeThumbnailOverride(after.file) !== undefined ||
    sourceVersion(after.file) !== selected.where.sourceVersion) return false
  return Boolean(await prisma.mediaJob.findFirst({ where: { ...selected.where, id: selected.thumbnail.id, outputKey: selected.artifact.key, outputBytes: selected.artifact.bytes } }))
}

const previewPriority = 50

async function leasedThumbnail(request: RenderRequest, { before, selected }: { before: LeaseSnapshot; selected: NonNullable<Awaited<ReturnType<typeof authorizedThumbnail>>> }) {
  const { worker, id, leaseHash } = request
  const { artifact } = selected
  const { file, job } = before
  if (artifact.bytes > MAX_PREVIEW_BYTES) return null
  const url = await signArtifactGet(file, { ...artifact, expiresAt: job.leaseExpiresAt, signal: request.signal }).catch(async (error: unknown) => {
    if (!artifactNeedsRepair(error)) throw error
    await enqueue({ file, priority: previewPriority, repair: selected.thumbnail })
    return undefined
  })
  if (url === undefined) return await deferMissingArtifact(job, request)
  const frameDigests = [{ digest: artifact.digest, timestampMs: 0 }]
  const bound = await prisma.aiJob.updateMany({ where: {
    id, workerId: worker.id, status: 'leased', leaseHash, attempt: job.attempt,
    sourceVersion: job.sourceVersion, scopeEpoch: job.scopeEpoch, leaseExpiresAt: { gt: new Date() },
    automaticRevoked: false, OR: [{ frameDigests: { equals: Prisma.DbNull } }, { frameDigests: { equals: frameDigests } }],
  }, data: { frameDigests } })
  if (bound.count !== 1) return null
  if (!await artifactLeaseStillValid({ before, request }, selected)) return null
  return { frames: [{ url, bytes: artifact.bytes, sha256: artifact.digest, mimeType: artifact.mime }] }
}

async function currentLease(before: LeaseSnapshot, request: RenderRequest) {
  const current = await loadLease(request.id)
  return current !== null && samePreviewLease(before, current) && await previewLeaseIsLive(current, {
    request: { worker: request.worker, leaseHash: request.leaseHash, now: new Date() }, signal: request.signal,
  })
}

type VerifiedFrame = { frame: PreviewFrame; verified: Awaited<ReturnType<typeof verifyArtifactHead>> }

const MAX_FRAME_IO_CONCURRENCY = 3

function frameIoAbort(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('Frame I/O aborted', { cause: reason })
}


type FrameIoWaiter = { signal: AbortSignal; grant: () => void; cancel: () => void }
let frameIoActive = 0
const frameIoWaiters: FrameIoWaiter[] = []

function createFrameIoRelease() {
  let released = false
  return () => {
    if (released) return
    released = true
    releaseFrameIo()
  }
}

function releaseFrameIo(): void {
  while (frameIoWaiters.length > 0) {
    const waiter = frameIoWaiters.shift()
    if (waiter === undefined) break
    if (waiter.signal.aborted) {
      waiter.cancel()
      continue
    }
    waiter.grant()
    return
  }
  frameIoActive -= 1
}

function acquireFrameIo(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(frameIoAbort(signal))
  if (frameIoActive < MAX_FRAME_IO_CONCURRENCY) {
    frameIoActive += 1
    return Promise.resolve(createFrameIoRelease())
  }
  return new Promise((resolve, reject) => {
    let onAbort: () => void = () => undefined
    const remove = () => signal.removeEventListener('abort', onAbort)
    const waiter: FrameIoWaiter = {
      signal,
      grant: () => {
        remove()
        resolve(createFrameIoRelease())
      },
      cancel: () => {
        remove()
        reject(frameIoAbort(signal))
      },
    }
    onAbort = () => {
      const index = frameIoWaiters.indexOf(waiter)
      if (index >= 0) frameIoWaiters.splice(index, 1)
      waiter.cancel()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    frameIoWaiters.push(waiter)
  })
}

async function mapFrameIo<T, R>(items: readonly T[], { signal, run }: {
  signal: AbortSignal; run: (item: T, signal: AbortSignal) => Promise<R>
}): Promise<R[]> {
  signal.throwIfAborted()
  const results = new Map<number, { value: R }>()
  const pending = items.entries()
  const stop = new AbortController()
  const combined = AbortSignal.any([signal, stop.signal])
  const { promise: failure, resolve: reportFailure } = Promise.withResolvers<{ error: unknown }>()
  const fail = (error: unknown) => {
    reportFailure({ error })
    stop.abort(error)
  }
  const onAbort = () => fail(frameIoAbort(signal))
  signal.addEventListener('abort', onAbort, { once: true })
  const worker = async () => {
    while (!combined.aborted) {
      const next = pending.next()
      if (next.done) return
      const [index, item] = next.value
      try {
        const release = await acquireFrameIo(combined)
        try {
          combined.throwIfAborted()
          results.set(index, { value: await run(item, combined) })
        } finally {
          release()
        }
      } catch (error) {
        fail(error)
        return
      }
    }
  }
  try {
    const workers = Array.from({ length: Math.min(MAX_FRAME_IO_CONCURRENCY, items.length) }, () => worker())
    const outcome = await Promise.race([Promise.all(workers), failure])
    if ('error' in outcome) throw outcome.error
    signal.throwIfAborted()
    return items.map((_item, index) => {
      const result = results.get(index)
      if (result === undefined) throw new Error('Missing frame I/O result')
      return result.value
    })
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function cachedFrames({ file, job, profile }: LeaseSnapshot, signal: AbortSignal): Promise<VerifiedFrame[] | null> {
  if (job.task !== 'face.analysis') return null
  const samples = parseFrameSamplesForProfile(job.frameDigests, profile)
  if (!samples.length) return null
  const receipts = await mapFrameIo(samples, { signal, run: async ({ digest, timestampMs }) => {
    const receipt = await getPublishedCanonicalPreview(prisma, { userId: file.userId, fileId: file.id, digest })
    return receipt ? { receipt, timestampMs } : null
  } })
  if (receipts.some(item => item === null)) return null
  const present = receipts.filter((item): item is NonNullable<typeof item> => item !== null)
  try {
    return await mapFrameIo(present, { signal, run: async ({ receipt, timestampMs }, abortSignal) => ({
      frame: { ...receipt, timestampMs }, verified: await verifyArtifactHead(file, { ...receipt, signal: abortSignal }),
    }) })
  } catch (error) {
    if (artifactNeedsRepair(error)) return null
    throw error
  }
}

async function persistFrames({ file, job }: LeaseSnapshot, { request, frames, proof }: {
  request: RenderRequest; frames: PreviewFrame[]; proof: string | null
}) {
  const { worker, id, leaseHash } = request
  const frameDigests = frames.map(({ digest, timestampMs }) => ({ digest, timestampMs }))
  const bind = async (tx: Pick<Prisma.TransactionClient, 'aiJob'>) => (await tx.aiJob.updateMany({ where: {
    id, userId: file.userId, workerId: worker.id, status: 'leased', leaseHash, attempt: job.attempt,
    sourceVersion: job.sourceVersion, scopeEpoch: job.scopeEpoch, leaseExpiresAt: { gt: new Date() },
    automaticRevoked: false, OR: [{ frameDigests: { equals: Prisma.DbNull } }, { frameDigests: { equals: frameDigests } }],
  }, data: { frameDigests } })).count === 1
  if (job.task !== 'face.analysis') return await bind(prisma)
  return await putCanonicalPreviews(prisma, {
    userId: file.userId, fileId: file.id, sourceVersion: resultSourceVersion(file),
    jobId: id, leaseHash, proof: proof ?? 'lease-canvas-v1', bind, frames,
  })
}

async function renderFrames(snapshot: LeaseSnapshot, request: RenderRequest) {
  const { file, job, profile } = snapshot
  const { edge, adaptiveFace } = inputRendition(job.task, profile)
  const singleFrame = profile?.sampling === 'single-v1'
  const faceSampling = faceSamplingForJob({
    job: { createdAt: job.createdAt },
    profile,
    task: job.task,
    mimeType: file.mimeType,
    edge,
    singleFrame,
    adaptiveFace,
  })
  const frames = await createVisualFrames({
    file, task: job.task, edge, adaptiveFace, singleFrame,
    ...(faceSampling === undefined ? {} : { faceSampling }),
    signal: request.signal,
    authorize: () => currentLease(snapshot, request),
  })
  const limit = profile?.maxFrames ?? MAX_INPUT_FRAMES
  if (adaptiveFace && frames.length > limit) return null
  return frames.slice(0, limit)
}

function withinFrameBudget(frames: PreviewFrame[] | null): frames is PreviewFrame[] {
  return frames !== null && frames.length > 0 && frames.reduce((sum, frame) => sum + frame.bytes, 0) <= MAX_FACE_BINARY_BYTES
}

async function initialFrameProof(snapshot: LeaseSnapshot, request: RenderRequest) {
  return snapshot.job.task === 'face.analysis' ? await captureProviderProof(snapshot.file, request.signal) : null
}

function matchesStoredManifest(frames: readonly PreviewFrame[], manifest: readonly FrameSample[]): boolean {
  return frames.length === manifest.length && frames.every((frame, index) => {
    const stored = manifest.at(index)
    return stored !== undefined && frame.digest === stored.digest && frame.timestampMs === stored.timestampMs
  })
}

function storedFrameManifest(snapshot: LeaseSnapshot): FrameSample[] | null | undefined {
  if (snapshot.job.frameDigests == null) return undefined
  const frames = parseFrameSamplesForProfile(snapshot.job.frameDigests, snapshot.profile)
  return frames.length === 0 ? null : frames
}

async function freshLeaseManifestMatches({
  before,
  request,
  frames,
  requireBound,
}: {
  before: LeaseSnapshot
  request: RenderRequest
  frames: readonly PreviewFrame[]
  requireBound: boolean
}): Promise<boolean> {
  const current = await loadLease(request.id)
  if (!current) return false
  if (!await previewLeaseIsLive(current, {
    request: { worker: request.worker, leaseHash: request.leaseHash, now: new Date() },
    signal: request.signal,
  })) return false
  if (!samePreviewLease(before, current)) return false
  const stored = storedFrameManifest(current)
  if (stored === null) return false
  if (stored === undefined) return !requireBound
  return matchesStoredManifest(frames, stored)
}

async function reuseCachedFrames({
  snapshot,
  request,
  cached,
  stored,
}: {
  snapshot: LeaseSnapshot
  request: RenderRequest
  cached: VerifiedFrame[]
  stored: FrameSample[] | undefined
}) {
  const frames = cached.map(item => item.frame)
  if (stored !== undefined && !matchesStoredManifest(frames, stored)) return null
  if (!withinFrameBudget(frames)) return null
  return await freshLeaseManifestMatches({ before: snapshot, request, frames, requireBound: true }) ? cached : null
}

async function frameProofUnchanged({
  file,
  proof,
  request,
}: {
  file: LeaseSnapshot['file']
  proof: string | null
  request: RenderRequest
}) {
  return proof === null || await captureProviderProof(file, request.signal) === proof
}

async function renderAndBindFrames(snapshot: LeaseSnapshot, {
  request,
  beginCommit,
  stored,
}: {
  request: RenderRequest
  beginCommit: () => void
  stored: FrameSample[] | undefined
}) {
  const { file } = snapshot
  const proof = await initialFrameProof(snapshot, request)
  const frames = await renderFrames(snapshot, request)
  if (!withinFrameBudget(frames)) return null
  // WHY: A retry or repair may only reuse the exact ordered digest and timestamp manifest already bound to the job.
  if (stored !== undefined && !matchesStoredManifest(frames, stored)) return null
  const inspected = await mapFrameIo(frames, { signal: request.signal, run: async (frame, signal) => ({
    frame, verified: await verifyArtifactHead(file, { ...frame, signal }),
  }) })
  if (!await frameProofUnchanged({ file, proof, request })) return null
  if (!await freshLeaseManifestMatches({
    before: snapshot, request, frames, requireBound: stored !== undefined,
  })) return null
  beginCommit()
  return await persistFrames(snapshot, { request, frames, proof }) ? inspected : null
}

async function bindFrames(snapshot: LeaseSnapshot, { request, beginCommit }: { request: RenderRequest; beginCommit: () => void }) {
  const stored = storedFrameManifest(snapshot)
  if (stored === null) return null
  const cached = await cachedFrames(snapshot, request.signal)
  if (cached) return await reuseCachedFrames({ snapshot, request, cached, stored })
  return await renderAndBindFrames(snapshot, { request, beginCommit, stored })
}

const inputFlights = new Map<string, Flight<VerifiedFrame[] | null>>()
const MAX_INPUT_FLIGHTS = 32
async function sharedInput(before: LeaseSnapshot, request: RenderRequest) {
  const key = JSON.stringify([request.id, before.job.attempt, before.job.sourceVersion, request.leaseHash])
  return await coalesceFlight({
    map: inputFlights, key, limit: MAX_INPUT_FLIGHTS, callerSignal: request.signal,
    produce: async (signal, beginCommit) => await bindFrames(before, { request: { ...request, signal }, beginCommit }),
  })
}

async function signedFrames(before: LeaseSnapshot, request: RenderRequest) {
  const selected = await sharedInput(before, request)
  if (!selected) return null
  const frames = selected.map(item => item.frame)
  const original = storedFrameManifest(before)
  if (original === null || (original !== undefined && !matchesStoredManifest(frames, original))) return null
  if (!await freshLeaseManifestMatches({ before, request, frames, requireBound: true })) return null
  const signed = await mapFrameIo(selected, { signal: request.signal, run: async ({ frame, verified }, signal) => ({
    url: await signArtifactGet(before.file, { ...frame, verified, signal, expiresAt: before.job.leaseExpiresAt }),
    bytes: frame.bytes, sha256: frame.digest, mimeType: frame.mime,
  }) })
  if (!await freshLeaseManifestMatches({ before, request, frames, requireBound: true })) return null
  return { frames: signed }
}

async function signAndBindPreparation(before: LeaseSnapshot, { request, rendered }: {
  request: RenderRequest; rendered: PreviewFrame[]
}) {
  const { file, job } = before
  const original = storedFrameManifest(before)
  if (original === null || (original !== undefined && !matchesStoredManifest(rendered, original))) return null
  const requireBound = original !== undefined
  if (!await freshLeaseManifestMatches({ before, request, frames: rendered, requireBound })) return null
  const frames = await mapFrameIo(rendered, { signal: request.signal, run: async (frame, signal) => ({
    url: await signArtifactGet(file, { ...frame, signal, expiresAt: job.leaseExpiresAt }),
    bytes: frame.bytes, sha256: frame.digest, mimeType: frame.mime,
  }) })
  if (!await freshLeaseManifestMatches({ before, request, frames: rendered, requireBound })
    || !await persistFrames(before, { request, frames: rendered, proof: null })) return null
  if (!await freshLeaseManifestMatches({ before, request, frames: rendered, requireBound: true })) return null
  return { frames }
}

function invalidPreparedStorage(error: unknown) {
  return artifactNeedsRepair(error) || (error instanceof HttpError && error.code === 'RENDITION_SOURCE_CHANGED')
}

async function preparedArtifacts(before: LeaseSnapshot, original: RenderRequest) {
  const request = { ...original, signal: AbortSignal.any([original.signal, AbortSignal.timeout(preparedInputRequestMs)]) }
  const { job, file } = before
  if (job.inputPreparationId == null || job.sourceVersion === null) return null
  const ref = { id: job.inputPreparationId, userId: job.userId, fileId: job.fileId, sourceVersion: job.sourceVersion }
  const input = await loadPreparedInput({ ...ref, task: job.task })
  if (!input) return await deferMissingArtifact(job, request)
  const invalidate = async () => {
    await invalidatePreparedInput({ ...ref, processingJobId: input.processingJobId })
    return await deferMissingArtifact(job, request)
  }
  const rendered = input.frames
  if (!rendered) return await invalidate()
  await assertOriginalPreviewAllowed(file)
  try {
    if (await preparedSourceProof(file, request.signal) === input.sourceProof)
      return await signAndBindPreparation(before, { request, rendered })
  } catch (error) {
    if (invalidPreparedStorage(error)) return await invalidate()
    if (original.signal.aborted) return null
    return await deferMissingArtifact(job, original)
  }
  return await invalidate()
}

function permanentPreviewFailure(error: unknown) {
  return error instanceof HttpError && !artifactNeedsRepair(error) && error.status < HTTP.INTERNAL_SERVER_ERROR && error.status !== HTTP.TOO_MANY_REQUESTS
}

/* WHY: A source object that no longer exists in storage can never become ready; deferring it forever would cycle the job indefinitely. The input policy decides per task: empty-result tasks complete with no frames, others fail terminally. Transient inspect failures still defer below. */
async function sourceObjectMissing(file: PreviewFile): Promise<boolean> {
  try {
    return await provider(file).inspect(file, file.providerFileId) === null
  } catch {
    return false
  }
}

export async function leasedArtifact(request: RenderRequest) {
  const { worker, id, leaseHash, signal } = request
  const before = await loadLease(id)
  if (!before || !await previewLeaseIsLive(before, { request: { worker, leaseHash, now: new Date() }, signal })) return null
  return typeof before.job.inputPreparationId === 'string'
    ? await preparedArtifacts(before, request) : await legacyArtifacts(before, request)
}

async function legacyArtifacts(before: LeaseSnapshot, request: RenderRequest) {
  const { signal } = request
  try {
    const selected = await authorizedThumbnail(before)
    return selected ? await leasedThumbnail(request, { before, selected }) : await signedFrames(before, request)
  } catch (error) {
    if (signal.aborted || !await currentLease(before, request)) return null
    if (await sourceObjectMissing(before.file)) {
      if (missingSourceAction(before.job.task) === 'empty-frames') return { frames: [] }
      throw new HttpError(HTTP.UNPROCESSABLE_CONTENT, 'AI_SOURCE_MISSING', 'Source object no longer exists.')
    }
    if (permanentPreviewFailure(error)) throw error
    return await deferMissingArtifact(before.job, request)
  }
}

const preparedInputRequestMs = 25_000
const previewRetryMs = 60_000

async function deferMissingArtifact(job: AiJob, request: RenderRequest): Promise<null> {
  const result = await prisma.aiJob.updateMany({ where: {
    id: job.id, userId: job.userId, workerId: request.worker.id, status: 'leased', leaseHash: request.leaseHash,
    leaseExpiresAt: { gt: new Date() }, attempt: job.attempt, automaticRevoked: false,
  }, data: {
    status: 'queued', attempt: Math.max(0, job.attempt - 1), workerId: null, leaseHash: null, leaseExpiresAt: null,
    availableAt: new Date(Date.now() + previewRetryMs), errorCode: 'AI_PREVIEW_PENDING',
  } })
  if (!result.count) return null
  throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'AI_PREVIEW_PENDING', 'Waiting for a verified preview.')
}
