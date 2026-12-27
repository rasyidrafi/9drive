import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { externalMayClaim, parseRouting, resolveRouting } from '../compression/routing.js'
import { taskFor } from '../media/queue.js'
import { routingModes as mediaRoutingModes } from '../media/types.js'
import { workerMode } from './executor-mode.js'
import { parseProcessingRoutingRecord, parseStoredRoutingRecord, resolveProcessingRouting } from './processing-admin-routing.js'
import { availableProcessingTasks } from './processing-store.js'
import type { RegistryAiGrant, RegistryWorker } from './registry.js'

type Rule = { mode: string; workerId?: string }
type Entry = { task: string; ready: boolean; reason: string | null }
type AiRoutingModule = { parseRouting(value: unknown): unknown; resolveRouting(value: unknown): Record<string, Rule> }
type AiEnrollmentModule = {
  approvedGrantsSchema: { safeParse(value: unknown): { success: true; data: RegistryAiGrant[] } | { success: false } }
}
type AiProfilesModule = { findProfile(grant: RegistryAiGrant): { peoplePolicy: string | null } | undefined }
type Inputs = {
  workers: RegistryWorker[]
  routing: Record<string, Rule>
  media: { imageEnabled: boolean; videoEnabled: boolean; imageRouting: string; videoRouting: string }
  processingTasks: readonly string[]
  aiTasks: readonly string[]
  isGroupingProfile?: (grant: RegistryAiGrant) => boolean
  now: Date
}

function routeAllows(rule: Rule | undefined, id: string): boolean {
  return rule !== undefined && rule.mode !== 'builtin-only' && (rule.mode !== 'specific' || rule.workerId === id)
}

function taskRoute(input: Inputs, task: string): Rule | undefined {
  return Object.getOwnPropertyDescriptor(input.routing, task)?.value as Rule | undefined
}

function cooling(until: string | null, now: Date): boolean {
  return until !== null && Date.parse(until) > now.getTime()
}

type WorkerTask = { worker: RegistryWorker; task: string; input: Inputs }

function mediaSupports({ worker, task, input }: WorkerTask): boolean {
  const media = worker.media
  const route = task === 'image.thumbnail' ? input.media.imageRouting : input.media.videoRouting
  const routed = route.startsWith('worker:') ? route === `worker:${worker.id}` :
    mediaRoutingModes.some(mode => mode === route) && route !== 'built-in-only'
  return media?.online === true && media.concurrency > 0 && !cooling(media.cooldownUntil, input.now) &&
    media.grants.some(grant => grant === task) && media.formats.some(format => taskFor(format) === task) && routed
}

function compressionSupports({ worker, task, input }: WorkerTask): boolean {
  const compression = worker.compression
  const route = taskRoute(input, task)
  return compression !== null && route !== undefined && compression.online && compression.concurrency > 0 &&
    !cooling(compression.cooldownUntil, input.now) && compression.grants.some(grant => grant === task) &&
    compression.advertisedTasks.some(grant => grant === task) &&
    externalMayClaim(route as Parameters<typeof externalMayClaim>[0], worker.id)
}

function processingSupports({ worker, task, input }: WorkerTask): boolean {
  const processing = worker.processing
  return routeAllows(taskRoute(input, task), worker.id) && processing?.online === true &&
    processing.concurrency > 0 && processing.grants.includes(task) && processing.advertisedTasks.includes(task)
}

function aiSupports({ worker, task, input }: WorkerTask): boolean {
  const ai = worker.ai
  return routeAllows(taskRoute(input, task), worker.id) && ai?.online === true && ai.concurrency > 0 &&
    ai.grants.some(grant => grant.task === task && grant.modelId !== '' && grant.modelRevision !== '')
}

function hasGroupingProfile(input: Inputs): boolean {
  const { isGroupingProfile } = input
  if (!isGroupingProfile) return true
  const task = 'face.analysis'
  return input.workers.some(worker => !worker.managed && aiSupports({ worker, task, input }) &&
    worker.ai?.grants.some(grant => grant.task === task && isGroupingProfile(grant)))
}

function workerSupports(options: WorkerTask): boolean {
  const { worker, task, input } = options
  if (worker.managed) return false
  if (task === 'image.thumbnail' || task === 'video.thumbnail') return mediaSupports(options)
  if (task === 'image.compress' || task === 'video.compress') return compressionSupports(options)
  if (input.processingTasks.includes(task)) return processingSupports(options)
  return aiSupports(options)
}

function dependencyFor(task: string, aiTasks: readonly string[]): string | null {
  if (task === 'people.grouping') return 'face.analysis'
  if (task === 'ai.preview') return null
  if (task === 'people.thumbnail' || aiTasks.includes(task)) return 'ai.preview'
  return null
}

type DependencyContext = { entries: Map<string, Entry>; aiTasks: readonly string[]; resolved: Set<string> }
function resolveDependency(entry: Entry, { entries, aiTasks, resolved }: DependencyContext): void {
  if (resolved.has(entry.task)) return
  resolved.add(entry.task)
  const dependency = dependencyFor(entry.task, aiTasks)
  if (!entry.ready || dependency === null) return
  const required = entries.get(dependency)
  if (required) resolveDependency(required, { entries, aiTasks, resolved })
  if (!required?.ready) {
    entry.ready = false
    entry.reason = `Dependency ${dependency} is not ready`
  }
}

function assessTask(task: string, input: Inputs): Entry {
  const disabled = (task === 'image.thumbnail' && !input.media.imageEnabled) ||
    (task === 'video.thumbnail' && !input.media.videoEnabled)
  const ready = !disabled && input.workers.some(worker => workerSupports({ worker, task, input }))
  return { task, ready, reason: ready ? null : disabled ? 'Task disabled by owner policy' : 'No eligible live external worker for owner route' }
}

export function assessReadiness(input: Inputs): Entry[] {
  const tasks = ['image.thumbnail', 'video.thumbnail', 'image.compress', 'video.compress', ...input.processingTasks, ...input.aiTasks]
  const entries = new Map<string, Entry>()
  for (const task of tasks) entries.set(task, assessTask(task, input))
  const context = { entries, aiTasks: input.aiTasks, resolved: new Set<string>() }
  for (const entry of entries.values()) resolveDependency(entry, context)
  const grouping = entries.get('people.grouping')
  if (grouping?.ready && !hasGroupingProfile(input)) {
    grouping.ready = false
    grouping.reason = 'No eligible face profile with an approved People policy'
  }
  return [...entries.values()]
}

export async function ownerReadiness({ userId, workers }: { userId: string; workers: RegistryWorker[] }, db = prisma) {
  const [policy, compression, media, credentials] = await Promise.all([
    db.workerPolicy.findUnique({ where: { userId }, select: { routing: true } }),
    db.compressionPolicy.findUnique({ where: { userId }, select: { routing: true } }),
    db.mediaPolicy.findUnique({ where: { userId } }),
    db.registeredWorker.findMany({ where: { userId }, select: { id: true, credentialHash: true, sessionHash: true, sessionExpiresAt: true, grants: true } }),
  ])
  const processingTasks = availableProcessingTasks(env.AI_ENABLED)
  const stored = policy?.routing
  const processing = resolveProcessingRouting({
    map: parseProcessingRoutingRecord({ record: parseStoredRoutingRecord(stored), tasks: processingTasks }),
    tasks: processingTasks,
  })
  const aiRoutingModule = '../ai/routing.js'
  const aiEnrollmentModule = '../ai/enrollment.js'
  const aiProfilesModule = '../ai/profiles.js'
  const ai = env.AI_ENABLED ? await import(aiRoutingModule) as AiRoutingModule : null
  const aiRouting = ai ? ai.resolveRouting(ai.parseRouting(stored)) : {}
  const enrollment = env.AI_ENABLED ? await import(aiEnrollmentModule) as AiEnrollmentModule : null
  const profiles = env.AI_ENABLED ? await import(aiProfilesModule) as AiProfilesModule : null
  const now = new Date()
  const eligibleCredentials = new Map(credentials.filter(row => row.credentialHash !== null && row.credentialHash !== '').map(row => [row.id, row]))
  const validatedWorkers = workers.filter(worker => eligibleCredentials.has(worker.id)).map(worker => {
    const credential = eligibleCredentials.get(worker.id)
    if (worker.ai === null) return worker
    if (enrollment && credential && credential.sessionHash !== null && credential.sessionHash !== '' &&
      credential.sessionExpiresAt !== null && credential.sessionExpiresAt > now) {
      const grants = enrollment.approvedGrantsSchema.safeParse(credential.grants)
      if (grants.success) return { ...worker, ai: { ...worker.ai, grants: grants.data } }
    }
    return { ...worker, ai: null }
  })
  return {
    mode: workerMode(),
    tasks: assessReadiness({
      workers: validatedWorkers, processingTasks, aiTasks: Object.keys(aiRouting), now,
      isGroupingProfile: grant => profiles?.findProfile(grant)?.peoplePolicy != null,
      routing: { ...resolveRouting(parseRouting(compression?.routing)), ...processing, ...aiRouting },
      media: media ?? { imageEnabled: true, videoEnabled: true, imageRouting: 'prefer-external', videoRouting: 'prefer-external' },
    }),
  }
}
