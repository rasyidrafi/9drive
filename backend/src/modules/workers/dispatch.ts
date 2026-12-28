import { prepareSource, type SourceRef } from './processing-source.js'
import { allowsExecutor } from './executor-mode.js'
import { discardRange, registerRange, type RangeSource } from './processing-range.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { collectOutput, discardWorkspace, processingRoot, processingTasks, stageInput } from './processing-store.js'

const PRODUCER_TTL_MS = 150_000
const CHECK_MS = 1_000
const RENEW_MS = 5_000
const RESULT_POLL_MS = 250
const MAX_ATTEMPTS = 3
const DEFAULT_PRIORITY = 2
const MAX_PRIORITY = 4
const CLAIM_GRACE_MS = 5_000
const rule = z.object({ mode: z.enum(['automatic', 'prefer-builtin', 'prefer-external', 'builtin-only', 'external-only', 'specific']), workerId: z.string().uuid().optional() })
type Rule = z.infer<typeof rule>
type Dispatch = {
  userId: string; task: string; signal: AbortSignal; input: string; outputDir: string
  sourceRef?: SourceRef; rangeSource?: RangeSource; params: Record<string, unknown>; priority?: number; check?: () => Promise<boolean>
}
type Submission = { verifyObject?: () => Promise<void>; id: string; options: Dispatch; route: Rule; attempt: number }
const local = { mode: 'builtin-only' } as const

function assertRouteAllowed(selected: Rule) {
  if (selected.mode === 'specific' && selected.workerId === undefined) throw new Error('Missing routing target')
  if (selected.mode === 'builtin-only' && !allowsExecutor(true)) throw new Error('Built-in executor disabled')
  if ((selected.mode === 'external-only' || selected.mode === 'specific') && !allowsExecutor(false)) {
    throw new Error('External executor disabled')
  }
}

export async function processingRoute({ userId, task }: { userId: string; task: string }): Promise<Rule> {
  if (!processingTasks.some(value => value === task)) throw new Error('Unknown processing task')
  const policy = await prisma.workerPolicy.findUnique({ where: { userId } })
  const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(policy?.routing ?? '{}'))
  const selected = rule.parse(Object.getOwnPropertyDescriptor(stored, task)?.value ?? local)
  assertRouteAllowed(selected)
  if (processingRoot() === null) throw new Error('Processing workspace unavailable')
  return selected
}

async function checkSource(options: Dispatch) {
  options.signal.throwIfAborted()
  if (options.check && !await options.check()) throw new Error('Processing source changed')
}

async function prepareInput(submission: Submission) {
  const { id, options } = submission
  if (options.rangeSource) {
    if (options.task !== 'ai.preview' || options.params.inputMode !== 'range') throw new Error('Invalid range task')
    registerRange(id, { ...options.rangeSource, signal: options.signal, check: () => verifySubmission(submission) })
  }
  const inputBytes = await stageInput(id, options.rangeSource ?? options.sourceRef ?? options.input)
  if (options.sourceRef) submission.verifyObject = await prepareSource(id, {
    userId: options.userId, inputBytes, ref: options.sourceRef, signal: options.signal,
  })
  return inputBytes
}

async function enqueue(submission: Submission) {
  const { id, options, route, attempt } = submission
  const inputBytes = await prepareInput(submission)
  await verifySubmission(submission)
  await prisma.processingJob.create({ data: {
    id, userId: options.userId, task: options.task, inputBytes, attempt,
    executionMode: route.mode,
    fallbackAt: new Date(Date.now() + (route.mode === 'prefer-builtin' || route.mode === 'prefer-external' ? CLAIM_GRACE_MS : 0)),
    targetWorkerId: route.mode === 'specific' ? route.workerId : null,
    params: z.record(z.string(), z.json()).parse(options.params),
    priority: z.number().int().min(0).max(MAX_PRIORITY).parse(options.priority ?? DEFAULT_PRIORITY),
    expiresAt: new Date(Date.now() + PRODUCER_TTL_MS),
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

async function refreshSubmission(submission: Submission, clock: { check: number; renew: number }) {
  if (Date.now() >= clock.check) {
    await verifySubmission(submission)
    clock.check = Date.now() + CHECK_MS
  }
  if (Date.now() >= clock.renew) {
    await prisma.processingJob.updateMany({ where: { id: submission.id, status: { in: ['queued', 'leased'] }, expiresAt: { gt: new Date() } },
      data: { expiresAt: new Date(Date.now() + PRODUCER_TTL_MS) } })
    clock.renew = Date.now() + RENEW_MS
  }
}

function shouldRetry(job: { status: string; leaseExpiresAt: Date | null }) {
  return job.status === 'failed' || (job.leaseExpiresAt !== null && job.leaseExpiresAt <= new Date())
}

async function waitForOutput(submission: Submission) {
  const { id, options } = submission
  const clock = { check: Date.now() + CHECK_MS, renew: Date.now() + RENEW_MS }
  for (;;) {
    await delay(RESULT_POLL_MS, undefined, { signal: options.signal })
    const job = await prisma.processingJob.findUniqueOrThrow({ where: { id }, select: { status: true, leaseExpiresAt: true, result: true, expiresAt: true } })
    if (job.status === 'completed') {
      await verifySubmission(submission)
      const result = z.record(z.string(), z.unknown()).parse(job.result)
      await submission.verifyObject?.()
      await collectOutput(id, options.outputDir)
      return result
    }
    if (job.status === 'cancelled' || job.expiresAt <= new Date()) throw new Error('Processing cancelled')
    if (shouldRetry(job)) return false
    await refreshSubmission(submission, clock)
  }
}

async function submit(submission: Submission) {
  const { id } = submission
  try {
    await enqueue(submission)
    return await waitForOutput(submission)
  } finally {
    discardRange(id)
    await cancel(id, 'DISPATCH_ENDED').catch(() => undefined)
    await prisma.processingJob.updateMany({ where: { id }, data: { params: {}, result: Prisma.DbNull } }).catch(() => undefined)
    await discardWorkspace(id).catch(() => undefined)
  }
}

// WHY: Each retry receives a fresh private workspace, so a late upload cannot overwrite a newer attempt.
export async function dispatch(options: Dispatch): Promise<Record<string, unknown>> {
  const route = await processingRoute(options)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await checkSource(options)
    const result = await submit({ id: randomUUID(), options, route, attempt })
    if (result !== false) return result
  }
  throw new Error('Processing attempts exhausted')
}
