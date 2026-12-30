import { serveProviderInput, processingSource } from './processing-source.js'
import { offerInput } from './signed-input.js'
import { readProcessingRange } from './processing-range.js'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { Prisma, type ProcessingJob } from '@prisma/client'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { errorCallback, requestCallback } from '../../middleware/express-callback.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { availableProcessingTasks, processingDir, processingTasks } from './processing-store.js'
import { canProcess, isRecoveryTask, needsRange, scratchInputBytes } from './processing-capabilities.js'
import { tokenHash } from './runtime.js'
import { PROCESSING_HEARTBEAT_MS } from './processing-heartbeat.js'
import { videoOutputLimits, type VideoOutputLimits } from '../renditions/video-output-budget.js'
import { verifiedEtagSchema } from '../s3/direct-requirements.js'
import { signArtifactPut, confirmArtifact, signArtifactInput } from '../s3/direct-artifact.js'
import { pinnedRecoveryPresentation } from '../media/recovered-input.js'
import { changed } from '../renditions/source-provider.js'
import { processingObjectKey } from './processing-object.js'

export const PROCESSING_LEASE_MS = 120_000
export { PROCESSING_HEARTBEAT_MS } from './processing-heartbeat.js'
export const MAX_PROCESSING_CONCURRENCY = 8
export const MIN_PROCESSING_CONCURRENCY = 1
export const MAX_OUTPUT_FILE_BYTES = 1_073_741_824
export const MAX_OUTPUT_TOTAL_BYTES = 4_294_967_296
export const MAX_OUTPUT_FILES = 64

const ACTIVE_STATUS = 'active'
const QUEUED_STATUS = 'queued'
const LEASED_STATUS = 'leased'
const COMPLETED_STATUS = 'completed'
const FAILED_STATUS = 'failed'
const WORKER_FAILED_CODE = 'WORKER_FAILED'
const OUTPUT_DIR_NAME = 'output'
const OUTPUT_TEMP_PREFIX = '.'
const OUTPUT_TEMP_SUFFIX = '.tmp'
const WORKSPACE_LOCK_NAME = '.workspace.lock'
const WORKSPACE_LOCK_STALE_MS = 3_600_000
const WORKSPACE_LOCK_ATTEMPTS = 2
const LEASE_CHECK_MS = 15_000
const BEARER_PREFIX = 'bearer '
const TOKEN_PATTERN = /^[\x21-\x7e]{1,512}$/
const OUTPUT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$/
const JOB_ID_SCHEMA = z.string().uuid()
const MAX_TOKEN_LENGTH = 512
const MAX_TASK_NAME_LENGTH = 40
const MAX_HOST_ID_LENGTH = 128
const MAX_HEARTBEAT_TASKS = processingTasks.length
const MAX_ETA_SECONDS = 604_800
const FULL_PROGRESS = 100
const SECOND_MS = 1000
const LEASE_TOKEN_BYTES = 32
const CLAIM_SCAN_LIMIT = 128
const AGING_INTERVAL_MS = 60_000
const MAX_AGING_BOOST = 4
const MAX_PRIORITY = 4
const MIN_PRIORITY = 0
const PRIVATE_FILE_MODE = 0o600
const PRIVATE_DIRECTORY_MODE = 0o700
const MAX_TRANSACTION_RETRIES = 3
const TRANSACTION_TIMEOUT_MS = 15_000
const BUILTIN_ID = '00000000-0000-4000-8000-000000000002'

type WorkerUser = { status: string; role: string } | null | undefined
type WorkerRow = Prisma.RegisteredWorkerGetPayload<{
  include: { user: { select: { status: true; role: true } } }
}>
type ProcessingWorker = {
  id: string
  userId: string
  credentialHash: string
  grants: string[]
  tasks: string[]
  heartbeatAt: Date | null
  concurrency: number
  resources: unknown
  capabilities: unknown
}
type AuthedRequest = Request & { processingWorker?: ProcessingWorker }
type WorkerArgs = [Request, Response, NextFunction]
type LeaseProof = { id: string; lease: string }
type HeartbeatInput = {
  tasks: string[]
  concurrency: number
  resources: Record<string, unknown> | null
  capabilities: Record<string, unknown> | null
}
type RenewInput = { progressPercent?: number; etaSeconds?: number }
type ClaimedProcessingJob = {
  id: string
  task: string
  leaseToken: string
  params: unknown
  inputBytes: string
  priority: number
}
type ClaimOptions = {
  worker: ProcessingWorker
  candidates: ProcessingJob[]
  tasks: string[]
  now: Date
  maxInputBytes?: bigint
}
type LeaseWhereOptions = { worker: ProcessingWorker; proof: LeaseProof; now: Date }
type LeaseRequest = { worker: ProcessingWorker; proof: LeaseProof; now?: Date }
type LeaseValidation = { worker: ProcessingWorker; hash: string; now: Date }
type RenewOptions = { worker: ProcessingWorker; proof: LeaseProof; input: RenewInput }
type CompleteOptions = { worker: ProcessingWorker; proof: LeaseProof; result: Record<string, unknown> }
type InputRequest = { res: Response; worker: ProcessingWorker; proof: LeaseProof }
type OutputRequest = { req: Request; worker: ProcessingWorker; proof: LeaseProof }
type OutputBudget = {
  existingBytes: bigint
  existingFiles: number
  existingSize: bigint
  hasTarget: boolean
}
type BudgetCheck = { declared: number | null; limits: VideoOutputLimits }
type WorkspaceLock = { release: () => Promise<void> }
type LeaseGuard = { signal: AbortSignal; stop: () => void }

const resourceSchema = z.strictObject({
  cpuPercent: z.number().min(0).max(FULL_PROGRESS).optional(),
  memoryBytes: z.number().int().nonnegative().optional(),
  memoryLimitBytes: z.number().int().nonnegative().optional(),
  gpuMemoryBytes: z.number().int().nonnegative().optional(),
  activeJobs: z.number().int().nonnegative().optional(),
  hostId: z.string().min(1).max(MAX_HOST_ID_LENGTH).optional(),
})
const MAX_CAPABILITY_BYTES = 16_384
const capabilitiesSchema = z.record(z.string().max(MAX_TASK_NAME_LENGTH), z.unknown())
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= MAX_CAPABILITY_BYTES)
const heartbeatSchema = z.strictObject({
  tasks: z.array(z.string().min(1).max(MAX_TASK_NAME_LENGTH))
    .min(1).max(MAX_HEARTBEAT_TASKS)
    .refine(values => new Set(values).size === values.length),
  concurrency: z.number().int().min(MIN_PROCESSING_CONCURRENCY).max(MAX_PROCESSING_CONCURRENCY),
  resources: resourceSchema.optional(),
  capabilities: capabilitiesSchema.optional(),
})
const heartbeatEnvelopeSchema = z.strictObject({
  protocolVersion: z.literal(2),
  capabilities: heartbeatSchema,
})
const renewSchema = z.strictObject({
  progressPercent: z.number().int().min(0).max(FULL_PROGRESS).optional(),
  etaSeconds: z.number().int().min(1).max(MAX_ETA_SECONDS).optional(),
})
const completeSchema = z.strictObject({
  result: z.record(z.string(), z.unknown()),
})
const emptySchema = z.strictObject({})
const claimSchema = z.strictObject({ maxInputBytes: z.string().regex(/^(0|[1-9]\d{0,18})$/).optional() })
const outputSchema = z.strictObject({ verifiedEtag: verifiedEtagSchema, action: z.enum(['sign', 'ack']), bytes: z.number().int().nonnegative().safe(), digest: z.string().regex(/^[a-fA-F0-9]{64}$/) })
const MAX_RECEIPT_KEY_LENGTH = 512
const MAX_RECEIPT_MIME_LENGTH = 100
const MAX_RECEIPT_BYTES = 4096
const receiptSchema = z.strictObject({ key: z.string().max(MAX_RECEIPT_KEY_LENGTH), bytes: z.number().int().nonnegative().safe(), digest: z.string().regex(/^[a-f0-9]{64}$/), mime: z.string().max(MAX_RECEIPT_MIME_LENGTH) })

function denied(): never {
  throw new HttpError(HTTP.UNAUTHORIZED, 'PROCESSING_AUTH', 'Processing worker authentication failed.')
}

function validationError(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
}

function staleLease(): never {
  throw new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.')
}

function notFound(): never {
  throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function outputLimit(): never {
  throw new HttpError(HTTP.CONTENT_TOO_LARGE, 'PROCESSING_OUTPUT_LIMIT', 'Output limit exceeded.')
}

function workspaceBusy(): never {
  throw new HttpError(HTTP.CONFLICT, 'WORKSPACE_BUSY', 'Workspace is busy.')
}

function singleHeader(values: string[] | undefined): string | undefined {
  return values?.length === 1 ? values[0] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null
  if (typeof value !== 'string') return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function taskEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.tasks)) return value.tasks
  return []
}

function parseGrants(value: unknown): string[] {
  const result: string[] = []
  for (const entry of taskEntries(value)) {
    const task = typeof entry === 'string' ? entry
      : isRecord(entry) && typeof entry.task === 'string' ? entry.task
        : null
    if (task !== null && task !== '' && !result.includes(task)) result.push(task)
  }
  return result
}

function parseTaskList(value: unknown): string[] {
  const result: string[] = []
  for (const entry of taskEntries(value)) {
    if (typeof entry === 'string' && entry !== '' && !result.includes(entry)) result.push(entry)
  }
  return result
}

function hasManagedKey(row: WorkerRow): boolean {
  return Boolean(row.managedKey)
}

function isActiveUser(user: WorkerUser): boolean {
  return user?.status === ACTIVE_STATUS
}

export function normalizeConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) ||
    value < MIN_PROCESSING_CONCURRENCY || value > MAX_PROCESSING_CONCURRENCY) {
    return MIN_PROCESSING_CONCURRENCY
  }
  return value
}

function freshHeartbeat(value: Date | null, now: Date): boolean {
  const heartbeat = asDate(value)
  return heartbeat !== null && now.getTime() - heartbeat.getTime() < PROCESSING_HEARTBEAT_MS
}

function clampPriority(value: number): number {
  if (!Number.isInteger(value)) return MIN_PRIORITY
  return Math.min(MAX_PRIORITY, Math.max(MIN_PRIORITY, value))
}

export function priorityScore(
  job: Pick<ProcessingJob, 'priority' | 'createdAt'>,
  now = new Date(),
): number {
  const createdAt = asDate(job.createdAt)
  const age = createdAt === null ? 0 : Math.max(0, now.getTime() - createdAt.getTime())
  const boost = Math.min(MAX_AGING_BOOST, Math.floor(age / AGING_INTERVAL_MS))
  return clampPriority(job.priority) + boost
}

function leaseExpiry(expiresAt: Date, now: Date): Date {
  return new Date(Math.min(now.getTime() + PROCESSING_LEASE_MS, expiresAt.getTime()))
}

function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) validationError()
  return parsed.data
}

function parseBearer(req: Request): string {
  const authorization = singleHeader(req.headersDistinct.authorization)
  if (authorization === undefined || !authorization.toLowerCase().startsWith(BEARER_PREFIX)) denied()
  const token = authorization.slice(BEARER_PREFIX.length)
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) denied()
  return token
}

async function authenticate(token: string): Promise<ProcessingWorker> {
  const credentialHash = tokenHash(token)
  const row = await prisma.registeredWorker.findFirst({
    where: {
      credentialHash,
      status: ACTIVE_STATUS,
      managedKey: null,
      user: { status: ACTIVE_STATUS },
    },
    include: { user: { select: { status: true, role: true } } },
  })
  if (row === null) denied()
  assertWorkerIdentity(row, credentialHash)
  const grants = parseGrants(row.processingGrants)
  if (grants.length === 0) denied()
  return {
    id: row.id,
    userId: row.userId,
    credentialHash,
    grants,
    tasks: parseTaskList(row.processingTasks),
    heartbeatAt: asDate(row.processingHeartbeatAt),
    concurrency: normalizeConcurrency(row.processingConcurrency),
    resources: row.processingResources,
    capabilities: row.processingCapabilities,
  }
}

function assertWorkerIdentity(row: WorkerRow, credentialHash: string): void {
  if (row.id === 'builtin' || row.id === BUILTIN_ID || row.credentialHash !== credentialHash ||
    !isActiveUser(row.user) || row.userId === '' || hasManagedKey(row)) denied()
}

function workerOf(req: Request): ProcessingWorker {
  const worker = (req as AuthedRequest).processingWorker
  if (worker === undefined) denied()
  return worker
}

function processingAuthentication() {
  return requestCallback(async ([req, , next]: WorkerArgs) => {
    const token = parseBearer(req)
    const worker = await authenticate(token)
    const authedRequest: AuthedRequest = req
    authedRequest.processingWorker = worker
    next()
  })
}

function parseHeartbeat({ body, worker }: { body: unknown; worker: ProcessingWorker }): HeartbeatInput {
  const input = parseBody(heartbeatEnvelopeSchema, body).capabilities
  const allowed = new Set<string>(availableProcessingTasks(env.AI_ENABLED))
  const granted = new Set(worker.grants)
  if (!input.tasks.every(task => allowed.has(task) && granted.has(task))) denied()
  return {
    tasks: input.tasks,
    concurrency: input.concurrency,
    resources: input.resources ?? null,
    capabilities: input.capabilities ?? null,
  }
}

function isAuthorizedWorker(row: WorkerRow, worker: ProcessingWorker): boolean {
  return row.id === worker.id && row.userId === worker.userId && row.userId !== '' &&
    row.status === ACTIVE_STATUS && !hasManagedKey(row) &&
    row.credentialHash === worker.credentialHash && isActiveUser(row.user) &&
    parseGrants(row.processingGrants).length > 0
}

async function lockWorker(
  tx: Prisma.TransactionClient,
  worker: ProcessingWorker,
): Promise<WorkerRow | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM workers WHERE id = ${worker.id} AND user_id = ${worker.userId} FOR UPDATE
  `
  if (rows.length === 0) return null
  return await tx.registeredWorker.findFirst({
    where: { id: worker.id, userId: worker.userId },
    include: { user: { select: { status: true, role: true } } },
  })
}

async function heartbeatWorker(worker: ProcessingWorker, input: HeartbeatInput): Promise<void> {
  const now = new Date()
  await processingTransaction(async (tx) => {
    const row = await lockWorker(tx, worker)
    if (row === null || !isAuthorizedWorker(row, worker)) denied()
    const grants = parseGrants(row.processingGrants)
    if (!input.tasks.every(task => grants.includes(task))) denied()
    const updated = await tx.registeredWorker.updateMany({
      where: {
        id: worker.id,
        userId: worker.userId,
        status: ACTIVE_STATUS,
        managedKey: null,
        credentialHash: worker.credentialHash,
      },
      data: {
        lastSeenAt: now,
        processingHeartbeatAt: now,
        processingTasks: input.tasks,
        processingConcurrency: input.concurrency,
        processingResources: input.resources === null ? Prisma.DbNull : input.resources as Prisma.InputJsonValue,
        processingCapabilities: input.capabilities === null ? Prisma.DbNull : input.capabilities as Prisma.InputJsonValue,
      },
    })
    if (updated.count !== 1) denied()
  })
}

function claimTasks(row: WorkerRow): string[] {
  const grants = parseGrants(row.processingGrants)
  const advertised = parseTaskList(row.processingTasks)
  const allowed = new Set<string>(availableProcessingTasks(env.AI_ENABLED))
  return grants.filter(task => advertised.includes(task) && allowed.has(task))
}

function executionAllowed(job: ProcessingJob, options: ClaimOptions): boolean {
  if (options.worker.id === 'builtin' || options.worker.id === BUILTIN_ID) return false
  return job.executionMode === 'external-only' ||
    (job.executionMode === 'specific' && job.targetWorkerId === options.worker.id)
}

function isClaimable(job: ProcessingJob, options: ClaimOptions): boolean {
  const expiresAt = asDate(job.expiresAt)
  return executionAllowed(job, options) && workerCanClaim(job, options) && job.status === QUEUED_STATUS &&
    (job.targetWorkerId === null || job.targetWorkerId === options.worker.id) &&
    expiresAt !== null && expiresAt > options.now
}

function workerCanClaim(job: ProcessingJob, options: ClaimOptions): boolean {
  return !isRecoveryTask(job.task) && job.userId === options.worker.userId &&
    options.tasks.includes(job.task) &&
    (options.maxInputBytes === undefined || scratchInputBytes(job) <= options.maxInputBytes) &&
    (options.worker.capabilities == null ? !needsRange(job) : canProcess(options.worker.capabilities, job))
}

async function claimCandidate(
  tx: Prisma.TransactionClient,
  options: ClaimOptions,
): Promise<ClaimedProcessingJob | null> {
  const ordered = [...options.candidates].sort((left, right) =>
    priorityScore(right, options.now) - priorityScore(left, options.now) ||
    left.createdAt.getTime() - right.createdAt.getTime() ||
    left.id.localeCompare(right.id))
  for (const candidate of ordered) {
    if (!isClaimable(candidate, options)) continue
    const expiresAt = asDate(candidate.expiresAt)
    if (expiresAt === null) continue
    const leaseExpiresAt = leaseExpiry(expiresAt, options.now)
    if (leaseExpiresAt <= options.now) continue
    const leaseToken = randomBytes(LEASE_TOKEN_BYTES).toString('base64url')
    const updated = await tx.processingJob.updateMany({
      where: {
        id: candidate.id,
        status: QUEUED_STATUS,
        userId: candidate.userId,
        task: candidate.task,
        targetWorkerId: candidate.targetWorkerId,
        executionMode: candidate.executionMode,
        expiresAt: { gt: options.now },
      },
      data: {
        status: LEASED_STATUS,
        workerId: options.worker.id,
        leaseHash: tokenHash(leaseToken),
        leaseExpiresAt,
        attempt: { increment: 1 },
        startedAt: options.now,
        completedAt: null,
        progressPercent: null,
        etaAt: null,
        errorCode: null,
      },
    })
    if (updated.count === 1) {
      return {
        id: candidate.id,
        task: candidate.task,
        leaseToken,
        params: candidate.params,
        inputBytes: candidate.inputBytes.toString(),
        priority: clampPriority(candidate.priority),
      }
    }
  }
  return null
}

export async function claimCandidates(
  tx: Prisma.TransactionClient,
  { worker, tasks, now, maxInputBytes }: { worker: ProcessingWorker; tasks: string[]; now: Date; maxInputBytes?: bigint },
): Promise<ProcessingJob[]> {
  const where = claimCandidatesWhere({ worker, tasks, now })
  const eligible: ProcessingJob[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await tx.processingJob.findMany({
      where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: CLAIM_SCAN_LIMIT,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    })
    const options = { worker, tasks, now, candidates: page, maxInputBytes }
    for (const job of page) if (isClaimable(job, options)) eligible.push(job)
    if (page.length < CLAIM_SCAN_LIMIT) break
    const last = page.at(-1)
    if (!last) break
    cursor = last.id
  }
  return eligible
}

function claimCandidatesWhere({ worker, tasks, now }: { worker: ProcessingWorker; tasks: string[]; now: Date }): Prisma.ProcessingJobWhereInput {
  return {
    status: QUEUED_STATUS,
    userId: worker.userId,
    task: { in: tasks },
    AND: [
      { OR: [{ targetWorkerId: null }, { targetWorkerId: worker.id }] },
      { OR: [
        { executionMode: 'external-only' },
        { executionMode: 'specific', targetWorkerId: worker.id },
      ] },
    ],
    expiresAt: { gt: now },
  }
}

async function claimProcessingJob(worker: ProcessingWorker, maxInputBytes?: bigint): Promise<ClaimedProcessingJob | null> {
  if (worker.id === 'builtin' || worker.id === BUILTIN_ID) denied()
  return await processingTransaction(async (tx) => {
    const row = await lockWorker(tx, worker)
    if (row === null || !isAuthorizedWorker(row, worker)) denied()
    const now = new Date()
    if (!freshHeartbeat(row.processingHeartbeatAt, now)) return null
    const tasks = claimTasks(row)
    if (tasks.length === 0) return null
    const capacity = normalizeConcurrency(row.processingConcurrency)
    const active = await tx.processingJob.count({
      where: { workerId: worker.id, status: LEASED_STATUS, leaseExpiresAt: { gt: now } },
    })
    if (active >= capacity) return null
    const current = { ...worker, capabilities: row.processingCapabilities }
    const candidates = await claimCandidates(tx, { worker: current, tasks, now, maxInputBytes })
    return await claimCandidate(tx, { worker: current, candidates, tasks, now, maxInputBytes })
  })
}

function leaseWhere({ worker, proof, now }: LeaseWhereOptions): Prisma.ProcessingJobWhereInput {
  if (worker.id === 'builtin' || worker.id === BUILTIN_ID) staleLease()
  return {
    id: proof.id,
    userId: worker.userId,
    workerId: worker.id,
    status: LEASED_STATUS,
    leaseHash: tokenHash(proof.lease),
    leaseExpiresAt: { gt: now },
    expiresAt: { gt: now },
  }
}

function hashesEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function isAvailableTask(task: string): boolean {
  return new Set<string>(availableProcessingTasks(env.AI_ENABLED)).has(task)
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

async function acquireWorkspaceLock(id: string): Promise<WorkspaceLock> {
  const workspaceDir = processingDir(id)
  await mkdir(workspaceDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const lockPath = join(workspaceDir, WORKSPACE_LOCK_NAME)
  const token = randomUUID()
  for (let attempt = 0; attempt < WORKSPACE_LOCK_ATTEMPTS; attempt++) {
    try {
      const handle = await open(lockPath, 'wx', PRIVATE_FILE_MODE)
      try {
        await handle.writeFile(token)
      } finally {
        await handle.close()
      }
      return {
        release: async () => {
          const current = await readFile(lockPath, 'utf8').catch(() => null)
          if (current === token) await rm(lockPath, { force: true }).catch(() => undefined)
        },
      }
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      const info = await stat(lockPath).catch(() => null)
      if (info === null) continue
      if (Date.now() - info.mtimeMs < WORKSPACE_LOCK_STALE_MS) workspaceBusy()
      await rm(lockPath, { force: true })
    }
  }
  workspaceBusy()
}

function guardLease({ worker, proof }: { worker: ProcessingWorker; proof: LeaseProof }): LeaseGuard {
  const controller = new AbortController()
  const check = async () => {
    try {
      const row = await prisma.registeredWorker.findFirst({
        where: { id: worker.id, userId: worker.userId },
        include: { user: { select: { status: true, role: true } } },
      })
      if (!row || !isAuthorizedWorker(row, worker)) denied()
      await requireLease({ worker: { ...worker, grants: parseGrants(row.processingGrants) }, proof })
    } catch {
      controller.abort()
    }
  }
  const timer = setInterval(() => { void check() }, LEASE_CHECK_MS)
  return {
    signal: controller.signal,
    stop: () => { clearInterval(timer) },
  }
}

function isLeaseValid(job: ProcessingJob, { worker, hash, now }: LeaseValidation): boolean {
  const leaseExpiresAt = asDate(job.leaseExpiresAt)
  const expiresAt = asDate(job.expiresAt)
  return job.status === LEASED_STATUS && job.workerId === worker.id && job.userId === worker.userId &&
    typeof job.leaseHash === 'string' && hashesEqual(job.leaseHash, hash) &&
    leaseExpiresAt !== null && leaseExpiresAt > now &&
    expiresAt !== null && expiresAt > now
}

async function requireLease({ worker, proof, now = new Date() }: LeaseRequest): Promise<ProcessingJob> {
  const hash = tokenHash(proof.lease)
  const job = await prisma.processingJob.findFirst({ where: leaseWhere({ worker, proof, now }) })
  if (job === null || !isLeaseValid(job, { worker, hash, now })) staleLease()
  if (!worker.grants.includes(job.task) || !isAvailableTask(job.task)) denied()
  return job
}

async function renewLease({ worker, proof, input }: RenewOptions): Promise<void> {
  const now = new Date()
  const job = await requireLease({ worker, proof, now })
  const expiresAt = asDate(job.expiresAt)
  if (expiresAt === null) staleLease()
  const data: Prisma.ProcessingJobUpdateManyMutationInput = {
    leaseExpiresAt: leaseExpiry(expiresAt, now),
  }
  if (input.progressPercent !== undefined) data.progressPercent = input.progressPercent
  if (input.etaSeconds !== undefined) data.etaAt = new Date(now.getTime() + input.etaSeconds * SECOND_MS)
  const updated = await prisma.processingJob.updateMany({
    where: leaseWhere({ worker, proof, now }),
    data,
  })
  if (updated.count !== 1) staleLease()
}

async function completeJob({ worker, proof, result }: CompleteOptions): Promise<void> {
  const job = await requireLease({ worker, proof })
  const lock = await acquireWorkspaceLock(job.id)
  try {
    const now = new Date()
    const updated = await prisma.processingJob.updateMany({
      where: leaseWhere({ worker, proof, now }),
      data: {
        status: COMPLETED_STATUS,
        result: result as Prisma.InputJsonValue,
        completedAt: now,
        leaseHash: null,
        leaseExpiresAt: null,
        etaAt: null,
        errorCode: null,
      },
    })
    if (updated.count !== 1) staleLease()
  } finally {
    await lock.release()
  }
}

async function failJob(worker: ProcessingWorker, proof: LeaseProof): Promise<void> {
  const job = await requireLease({ worker, proof })
  const lock = await acquireWorkspaceLock(job.id)
  try {
    const now = new Date()
    const updated = await prisma.processingJob.updateMany({
      where: leaseWhere({ worker, proof, now }),
      data: {
        status: FAILED_STATUS,
        errorCode: WORKER_FAILED_CODE,
        completedAt: now,
        leaseHash: null,
        leaseExpiresAt: null,
        etaAt: null,
      },
    })
    if (updated.count !== 1) staleLease()
  } finally {
    await lock.release()
  }
}

async function serveRange({ res, worker, proof }: InputRequest, job: ProcessingJob) {
  const guard = guardLease({ worker, proof })
  const disconnect = new AbortController()
  const close = () => disconnect.abort()
  res.once('close', close)
  try {
    const signal = AbortSignal.any([guard.signal, disconnect.signal])
    const header = res.req.get('range') ?? ''
    await readProcessingRange(job.id, { header, signal, offer: async () => {
      const source = await processingSource(job)
      if (!source) throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'PROCESSING_INPUT_UNAVAILABLE', 'Processing input unavailable.')
      const checkSource = async () => {
        await requireLease({ worker, proof })
        if (!await processingSource(job)) notFound()
      }
      if (source.recoveryPin != null && !source.preview) {
        const artifact = await pinnedRecoveryPresentation(source.file, source.recoveryPin)
        if (BigInt(artifact.bytes) !== job.inputBytes) throw changed()
        const ticket = await signArtifactInput(source.file, { ...artifact, range: header, expiresAt: job.leaseExpiresAt })
        await checkSource()
        res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
        return
      }
      await offerInput(res, { ...source, range: header, check: checkSource })
    } })
  } finally {
    res.off('close', close)
    guard.stop()
  }
}

async function serveInput({ res, worker, proof }: InputRequest): Promise<void> {
  const job = await requireLease({ worker, proof })
  if (needsRange(job)) return await serveRange({ res, worker, proof }, job)
  if (await serveProviderInput(res, { job, check: () => requireLease({ worker, proof }) })) return
  throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'PROCESSING_INPUT_UNAVAILABLE', 'Processing input unavailable.')
}

async function receiptBytes(path: string): Promise<bigint> {
  if ((await stat(path)).size > MAX_RECEIPT_BYTES) outputLimit()
  const raw = await readFile(path, 'utf8')
  let value: unknown
  try { value = JSON.parse(raw) } catch { outputLimit() }
  const receipt = receiptSchema.safeParse(value)
  if (!receipt.success) outputLimit()
  return BigInt(receipt.data.bytes)
}

async function outputBudget(outputDir: string, name: string): Promise<OutputBudget> {
  const entries = await readdir(outputDir, { withFileTypes: true })
  let existingBytes = BigInt(0)
  let existingSize = BigInt(0)
  let hasTarget = false
  for (const entry of entries) {
    if (!entry.isFile()) outputLimit()
    const size = await receiptBytes(join(outputDir, entry.name))
    existingBytes += size
    if (entry.name === name) {
      hasTarget = true
      existingSize = size
    }
  }
  return { existingBytes, existingFiles: entries.length, existingSize, hasTarget }
}

function checkOutputBudget(budget: OutputBudget, { declared, limits }: BudgetCheck): void {
  if (!budget.hasTarget && budget.existingFiles >= limits.files) outputLimit()
  if (declared === null) return
  if (declared > limits.fileBytes) outputLimit()
  if (budget.existingBytes - budget.existingSize + BigInt(declared) > BigInt(limits.totalBytes)) {
    outputLimit()
  }
}

function outputName(req: Request): string {
  const name = req.params.name
  if (typeof name !== 'string' || !OUTPUT_NAME_PATTERN.test(name)) validationError()
  return name
}

function safeOutputPath(outputDir: string, name: string): string {
  const finalPath = resolve(outputDir, name)
  if (dirname(finalPath) !== resolve(outputDir)) validationError()
  return finalPath
}

async function removeTemp(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined)
}

const OUTPUT_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
  '.json': 'application/json', '.vtt': 'text/vtt',
}

async function writeOutputReceipt({ workspaceDir, outputDir, name, options, worker, proof }: {
  workspaceDir: string; outputDir: string; name: string; options: object; worker: OutputRequest['worker']; proof: OutputRequest['proof']
}): Promise<void> {
  const tempPath = join(workspaceDir, `${OUTPUT_TEMP_PREFIX}${randomUUID()}${OUTPUT_TEMP_SUFFIX}`)
  try {
    await writeFile(tempPath, JSON.stringify(options), { flag: 'wx', mode: PRIVATE_FILE_MODE })
    await requireLease({ worker, proof })
    await rename(tempPath, safeOutputPath(outputDir, name))
  } finally {
    await removeTemp(tempPath)
  }
}

async function prepareOutputBudget({ job, outputDir, name, bytes }: {
  job: ProcessingJob; outputDir: string; name: string; bytes: number
}): Promise<void> {
  await mkdir(outputDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const budget = await outputBudget(outputDir, name)
  const limits = job.task === 'video.rendition' ? videoOutputLimits() : {
    files: MAX_OUTPUT_FILES, fileBytes: MAX_OUTPUT_FILE_BYTES, totalBytes: MAX_OUTPUT_TOTAL_BYTES,
  }
  checkOutputBudget(budget, { declared: bytes, limits })
}

async function acknowledgeOutput({ job, source, options, workspaceDir, outputDir, name, worker, proof, verifiedEtag }: {
  job: ProcessingJob; source: NonNullable<Awaited<ReturnType<typeof processingSource>>>
  options: ReturnType<typeof outputDeclaration>; verifiedEtag?: string; workspaceDir: string; outputDir: string; name: string
  worker: OutputRequest['worker']; proof: OutputRequest['proof']
}) {
  const ticket = await confirmArtifact(source.file, { ...options, expiresAt: job.leaseExpiresAt, verifiedEtag })
  await requireLease({ worker, proof })
  if (!await processingSource(job)) notFound()
  if (ticket) return ticket
  await writeOutputReceipt({ workspaceDir, outputDir, name, options, worker, proof })
  return null
}

function outputDeclaration(name: string, options: { jobId: string; digest: string; bytes: number }) {
  const digest = options.digest.toLowerCase()
  return { key: processingObjectKey({ jobId: options.jobId, name, digest }), bytes: options.bytes, digest,
    mime: OUTPUT_MIME[extname(name).toLowerCase()] ?? 'application/octet-stream' }
}

async function requireOutputSource(job: ProcessingJob) {
  const source = await processingSource(job)
  if (!source) throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'PROCESSING_INPUT_UNAVAILABLE', 'Processing input unavailable.')
  return source
}

async function storeOutput({ req, worker, proof }: OutputRequest) {
  const job = await requireLease({ worker, proof })
  const input = parseBody(outputSchema, req.body)
  const name = outputName(req)
  const options = outputDeclaration(name, { jobId: job.id, ...input })
  const workspaceDir = processingDir(job.id)
  const outputDir = join(workspaceDir, OUTPUT_DIR_NAME)
  const lock = await acquireWorkspaceLock(job.id)
  try {
    await prepareOutputBudget({ job, outputDir, name, bytes: input.bytes })
    await requireLease({ worker, proof })
    const source = await requireOutputSource(job)
    if (input.action === 'sign') {
      const signed = await signArtifactPut(source.file, { ...options, expiresAt: job.leaseExpiresAt })
      await requireLease({ worker, proof })
      if (!await processingSource(job)) notFound()
      return signed
    }
    return await acknowledgeOutput({ job, source, options, workspaceDir, outputDir, name, worker, proof, verifiedEtag: input.verifiedEtag })
  } finally {
    await lock.release()
  }
}

function parseJobId(req: Request): string {
  const parsed = JOB_ID_SCHEMA.safeParse(req.params.id)
  if (!parsed.success) notFound()
  return parsed.data
}

function parseLease(req: Request): string {
  const lease = singleHeader(req.headersDistinct['x-worker-lease'])
  if (lease === undefined || lease.length === 0 || lease.length > MAX_TOKEN_LENGTH ||
    !TOKEN_PATTERN.test(lease)) staleLease()
  return lease
}

function leaseProof(req: Request): LeaseProof {
  return { id: parseJobId(req), lease: parseLease(req) }
}

function isTransient(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' ||
    (error.code === 'P2010' && ['1205', '1213'].includes(String(error.meta?.code))))
}

async function processingTransaction<T>(
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, {
        // WHY: The worker lock serializes capacity checks and conditional updates fence competing claimants.
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: TRANSACTION_TIMEOUT_MS,
      })
    } catch (error) {
      if (attempt >= MAX_TRANSACTION_RETRIES || !isTransient(error)) throw error
    }
  }
}

const challengeProcessing = errorCallback(([error, , res, next]) => {
  if (error instanceof HttpError && error.status === HTTP.UNAUTHORIZED) {
    res.set('WWW-Authenticate', 'Bearer')
  }
  next(error)
})

function registerRoutes(router: Router): void {
  router.use(privateResponse({ vary: ['Authorization', 'X-Worker-Lease'], nosniff: true }))
  const requireWorker = processingAuthentication()
  router.post('/heartbeat', requireWorker, async (req, res) => {
    const worker = workerOf(req)
    const input = parseHeartbeat({ body: req.body, worker })
    await heartbeatWorker(worker, input)
    res.json({})
  })
  router.post('/claim', requireWorker, async (req, res) => {
    const { maxInputBytes } = parseBody(claimSchema, req.body ?? {})
    res.json({ job: await claimProcessingJob(workerOf(req), maxInputBytes === undefined ? undefined : BigInt(maxInputBytes)) })
  })
  router.get('/jobs/:id/input', requireWorker, async (req, res) => {
    await serveInput({ res, worker: workerOf(req), proof: leaseProof(req) })
  })
  router.post('/jobs/:id/output/:name', requireWorker, async (req, res) => {
    const signed = await storeOutput({ req, worker: workerOf(req), proof: leaseProof(req) })
    if (signed) res.status('etag' in signed ? HTTP.ACCEPTED : HTTP.OK).json(signed)
    else res.status(HTTP.NO_CONTENT).end()
  })
  router.post('/jobs/:id/renew', requireWorker, async (req, res) => {
    const input = parseBody(renewSchema, req.body ?? {})
    await renewLease({ worker: workerOf(req), proof: leaseProof(req), input })
    res.json({})
  })
  router.post('/jobs/:id/complete', requireWorker, async (req, res) => {
    const { result } = parseBody(completeSchema, req.body)
    await completeJob({ worker: workerOf(req), proof: leaseProof(req), result })
    res.json({})
  })
  router.post('/jobs/:id/fail', requireWorker, async (req, res) => {
    parseBody(emptySchema, req.body ?? {})
    await failJob(workerOf(req), leaseProof(req))
    res.json({})
  })
  router.post(['/jobs/:id/cancel', '/jobs/:id/retry'], requireWorker, async (req, res) => {
    parseBody(emptySchema, req.body)
    await failJob(workerOf(req), leaseProof(req))
    res.json({})
  })
  router.use(() => {
    notFound()
  })
  router.use(challengeProcessing)
}

export function createProcessingRouter(): Router {
  const router = Router()
  registerRoutes(router)
  return router
}

export const processingRouter = createProcessingRouter()
