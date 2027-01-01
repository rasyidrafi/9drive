import { MAX_GROUPING_BYTES, PROCESSING_ENVELOPE_BYTES } from './processing-limits.js'
import { prepareSource, registerPreviewCheck, discardPreviewCheck, type SourceRef } from './processing-source.js'
import { discardRange, registerRange, type RangeSource } from './processing-range.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { abandonAbortedProcessingArtifacts } from '../s3/private-artifacts.js'
import { join } from 'node:path'
import { collectOutput, discardWorkspace, processingDir, processingRoot, processingTasks, stageInput } from './processing-store.js'
import { detachedGroupingJobData, deleteDetachedGroupingEvidence } from './grouping-evidence.js'

const PRODUCER_TTL_MS = 150_000
const CHECK_MS = 1_000
const RENEW_WINDOW_MS = 60_000
const RESULT_POLL_MS = 250
const MAX_INLINE_ATTEMPTS = 3
const DEFAULT_PRIORITY = 2
const MAX_PRIORITY = 4
const rule = z.object({ mode: z.enum(['external-only', 'specific']), workerId: z.string().uuid().optional() })
type Rule = z.infer<typeof rule>
type Dispatch = {
  userId: string; task: string; signal: AbortSignal; outputDir?: string
  readReceipts?: (options: { directory: string; jobId: string; result: Record<string, unknown> }) => Promise<Record<string, unknown>>
  sourceRef?: SourceRef; rangeSource?: RangeSource; params: Record<string, unknown>; priority?: number; check?: () => Promise<boolean>
  onSubmission?: (id: string) => Promise<void>;
  onState?: (state: { status: string; claimed: boolean }) => void
  // WHY: Internal callers such as event-mode previews must not re-enqueue a fresh provider budget.
  singleAttempt?: boolean
}
type Submission = { verifyObject?: () => Promise<void>; id: string; options: Dispatch; route: Rule; attempt: number }
const external = { mode: 'external-only' } as const

function assertRouteAllowed(selected: Rule) {
  if (selected.mode === 'specific' && selected.workerId === undefined) throw new Error('Missing routing target')
  if (selected.mode === 'external-only' && selected.workerId !== undefined) throw new Error('Unexpected routing target')
  if (selected.workerId === '00000000-0000-4000-8000-000000000002') throw new Error('External worker required')
}

export async function processingRoute({ userId, task }: { userId: string; task: string }): Promise<Rule> {
  if (!processingTasks.some(value => value === task)) throw new Error('Unknown processing task')
  const policy = await prisma.workerPolicy.findUnique({ where: { userId } })
  const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(policy?.routing ?? '{}'))
  const selected = rule.parse(Object.getOwnPropertyDescriptor(stored, task)?.value ?? external)
  assertRouteAllowed(selected)
  if (processingRoot() === null) throw new Error('Processing workspace unavailable')
  return selected
}

async function checkSource(options: Dispatch) {
  options.signal.throwIfAborted()
  if (options.check && !await options.check()) throw new Error('Processing source changed')
}

async function prepareGrouping({ id, options }: Submission) {
  if (options.sourceRef || options.rangeSource || options.outputDir !== undefined) throw new Error('Invalid grouping source')
  const encoded = JSON.stringify(options.params)
  const bytes = Buffer.byteLength(encoded)
  if (bytes > MAX_GROUPING_BYTES + Buffer.byteLength('{"request":}')) throw new Error('Grouping evidence exceeds limit')
  // WHY: Allow for SQL escaping, MySQL JSON reserialization and protocol overhead.
  const packetBytes = 2 * Buffer.byteLength(JSON.stringify(encoded)) + PROCESSING_ENVELOPE_BYTES
  const rows = await prisma.$queryRaw<Array<{ packet: bigint | number }>>`SELECT @@max_allowed_packet AS packet`
  const packet = rows.at(0)?.packet
  if (packet === undefined || BigInt(packet) < BigInt(packetBytes)) throw new Error('Grouping metadata exceeds database packet limit')
  return await stageInput(id, { size: bytes })
}

function registerPreviewInput(submission: Submission) {
  const { id, options } = submission
  if (!options.check || !options.readReceipts) throw new Error('Missing preview authority')
  registerPreviewCheck(id, () => verifySubmission(submission))
}

function registerRangeInput(submission: Submission) {
  const { id, options } = submission
  if (options.task !== 'ai.preview' || options.params.inputMode !== 'range') throw new Error('Invalid range task')
  if (!options.rangeSource) throw new Error('Invalid range task')
  registerRange(id, { ...options.rangeSource, signal: options.signal, check: () => verifySubmission(submission) })
}

async function prepareInput(submission: Submission) {
  const { id, options } = submission
  if (options.task === 'people.grouping') return await prepareGrouping(submission)
  if (!options.sourceRef) throw new Error('Direct processing source required')
  if (options.rangeSource && options.rangeSource.size !== options.sourceRef.size) throw new Error('Invalid range source')
  if (options.task === 'people.thumbnail' || options.task === 'ai.preview') registerPreviewInput(submission)
  if (options.rangeSource) registerRangeInput(submission)
  const inputBytes = await stageInput(id, options.sourceRef)
  submission.verifyObject = await prepareSource(id, {
    userId: options.userId, inputBytes, ref: options.sourceRef, signal: options.signal,
  })
  return inputBytes
}

async function enqueue(submission: Submission) {
  const { id, options, route, attempt } = submission
  const inputBytes = await prepareInput(submission)
  await verifySubmission(submission)
  const params = z.record(z.string(), z.json()).parse(options.params)
  const priority = z.number().int().min(0).max(MAX_PRIORITY).parse(options.priority ?? DEFAULT_PRIORITY)
  const expiresAt = new Date(Date.now() + PRODUCER_TTL_MS)
  const common = {
    id, userId: options.userId, task: options.task, inputBytes, attempt,
    sourceFileId: options.sourceRef?.id, sourceVersion: options.sourceRef?.version,
    priority, expiresAt,
  }
  if (options.task === 'people.grouping') {
    await prisma.processingJob.create({ data: {
      ...common,
      ...detachedGroupingJobData({
        mode: route.mode,
        targetWorkerId: route.mode === 'specific' ? route.workerId ?? null : null,
        params,
        expiresAt,
      }),
    } })
    return
  }
  await prisma.processingJob.create({ data: {
    ...common,
    executionMode: route.mode,
    targetWorkerId: route.mode === 'specific' ? route.workerId : null,
    params,
  } })
}

async function cancel(id: string, errorCode: string) {
  await prisma.processingJob.updateMany({ where: { id, status: { in: ['queued', 'leased'] } }, data: {
    status: 'cancelled', completedAt: new Date(), errorCode, leaseHash: null, leaseExpiresAt: null,
  } })
}

async function verifySubmission({ options, route }: Submission) {
  await checkSource(options)
  const current = await processingRoute(options)
  if (current.mode !== route.mode || current.workerId !== route.workerId) throw new Error('Worker routing changed')
}

async function refreshSubmission(submission: Submission, { clock, expiresAt }: {
  clock: { check: number; renew: number }; expiresAt: Date
}) {
  if (Date.now() >= clock.check) {
    await verifySubmission(submission)
    clock.check = Date.now() + CHECK_MS
  }
  const now = Date.now()
  if (expiresAt.getTime() <= now || expiresAt.getTime() - now > RENEW_WINDOW_MS) return
  if (now < clock.renew) return
  const current = new Date(now)
  const due = new Date(now + RENEW_WINDOW_MS)
  await prisma.processingJob.updateMany({ where: { id: submission.id, status: { in: ['queued', 'leased'] },
    expiresAt: { gt: current, lte: due } }, data: { expiresAt: new Date(now + PRODUCER_TTL_MS) } })
  clock.renew = now + CHECK_MS
}

function shouldRetry(job: { status: string; leaseExpiresAt: Date | null }) {
  return job.status === 'failed' || (job.leaseExpiresAt !== null && job.leaseExpiresAt <= new Date())
}

async function finishOutput(submission: Submission, output: unknown) {
  const { id, options } = submission
  await verifySubmission(submission)
  const result = z.record(z.string(), z.unknown()).parse(output)
  await submission.verifyObject?.()
  if (options.readReceipts) return await options.readReceipts({ directory: join(processingDir(id), 'output'), jobId: id, result })
  if (options.task !== 'people.grouping') {
    if (options.outputDir === undefined || options.outputDir === '') throw new Error('Missing output directory')
    await collectOutput(id, options.outputDir)
  }
  return result
}

async function waitForOutput(submission: Submission) {
  const { id, options } = submission
  const clock = { check: Date.now() + CHECK_MS, renew: 0 }
  let observedState = ''
  for (;;) {
    await delay(RESULT_POLL_MS, undefined, { signal: options.signal })
    const job = await prisma.processingJob.findUniqueOrThrow({ where: { id }, select: { status: true, leaseExpiresAt: true, result: true, expiresAt: true } })
    const claimed = job.status === 'leased' || job.status === 'completed'
    const state = `${job.status}:${claimed}`
    if (state !== observedState) {
      observedState = state
      options.onState?.({ status: job.status, claimed })
    }
    if (job.status === 'completed') return await finishOutput(submission, job.result)
    if (job.status === 'cancelled' || job.expiresAt <= new Date()) throw new Error('Processing cancelled')
    if (shouldRetry(job)) return false
    await refreshSubmission(submission, { clock, expiresAt: job.expiresAt })
  }
}

async function submit(submission: Submission) {
  const { id, options } = submission
  try {
    await options.onSubmission?.(id)
    await enqueue(submission)
    return await waitForOutput(submission)
  } finally {
    discardRange(id)
    discardPreviewCheck(id)
    await cancel(id, 'DISPATCH_ENDED').catch(() => undefined)
    if (options.task === 'people.grouping') {
      await deleteDetachedGroupingEvidence({ db: prisma, jobId: id }).catch(() => undefined)
      await prisma.processingJob.updateMany({ where: { id, result: { not: Prisma.DbNull } },
        data: { result: Prisma.DbNull } }).catch(() => undefined)
    } else {
      await abandonAbortedProcessingArtifacts(id).catch(() => undefined)
      await prisma.processingJob.updateMany({ where: { id }, data: { params: {}, result: Prisma.DbNull } }).catch(() => undefined)
    }
    await discardWorkspace(id).catch(() => undefined)
  }
}

export async function dispatch(options: Dispatch): Promise<Record<string, unknown>> {
  const route = await processingRoute(options)
  const queuedRendition = ['image.rendition', 'video.rendition', 'video.frame'].includes(options.task)
  if (queuedRendition && !options.sourceRef) {
    throw new Error('Renditions require a direct source and external executor')
  }
  // WHY: Renditions, durable AI preparation and event previews already back off outside the dispatcher.
  const attempts = queuedRendition || options.onSubmission !== undefined || options.singleAttempt === true
    ? 1
    : MAX_INLINE_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt++) {
    await checkSource(options)
    const result = await submit({ id: randomUUID(), options, route, attempt })
    if (result !== false) return result
  }
  throw new Error('Processing attempts exhausted')
}
