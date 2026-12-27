import { aiConfig } from './config.js'
import type { Queue } from 'bullmq'
import { lookup } from 'node:dns/promises'
import { AUTOMATION_OWNER_BATCH, listAutomationOwners, reconcileUploads } from './automation-service.js'
import { reapExpiredJobLeases } from './job-service.js'
import { prisma } from '../../config/prisma.js'
import { sweepCanonicalPreviews } from './canonical-preview.js'

const MAX_QUEUE_WAIT_MS = 20_000
const AUTOMATION_POLL_MS = 5_000
const AUTOMATION_BACKLOG_POLL_MS = 50
const PREVIEW_SWEEP_INTERVAL_MS = 60_000

// DESIGN: MySQL owns all leases. Redis carries only wakeups and housekeeping.
const waiters = new Set<() => void>()
function wake() {
  for (const done of waiters) done()
}
export async function waitForQueue(ms: number, signal: AbortSignal) {
  if (signal.aborted || ms <= 0) return
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      waiters.delete(done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.min(MAX_QUEUE_WAIT_MS, ms))
    waiters.add(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

let queue: Queue | undefined
let brokerStarting = false
let degraded = false
function offline() {
  if (!degraded) console.warn('{"event":"ai_scheduler_unavailable"}')
  degraded = true
}
export async function notifyQueue() {
  wake()
  if (!queue) return
  try {
    await queue.add('wake', {}, { deduplication: { id: 'wake', ttl: 250 }, removeOnComplete: true, removeOnFail: 10 })
  } catch { offline() }
}

let automationStarted = false
function startAutomation() {
  if (automationStarted) return
  automationStarted = true
  let after: string | undefined
  let backlog = false
  let nextPreviewSweep = 0
  async function expirePreviews() {
    if (Date.now() < nextPreviewSweep) return
    nextPreviewSweep = Date.now() + PREVIEW_SWEEP_INTERVAL_MS
    try { await sweepCanonicalPreviews(prisma) }
    catch { console.warn('{"event":"ai_preview_sweep_failed"}') }
  }
  const run = async () => {
    let delay = AUTOMATION_POLL_MS
    try {
      await expirePreviews()
      const owners = await listAutomationOwners(after)
      for (const { userId } of owners) {
        try {
          const { queued, more } = await reconcileUploads(userId)
          backlog ||= more
          if (queued) void notifyQueue()
        } catch {
          console.warn('{"event":"ai_automation_owner_scan_failed"}')
        }
      }
      if (owners.length === AUTOMATION_OWNER_BATCH) {
        after = owners[owners.length - 1].userId
        delay = AUTOMATION_BACKLOG_POLL_MS
      } else {
        after = undefined
        if (backlog) delay = AUTOMATION_BACKLOG_POLL_MS
        backlog = false
      }
    } catch {
      console.warn('{"event":"ai_automation_scan_failed"}')
    } finally {
      setTimeout(() => void run(), delay).unref()
    }
  }
  // WHY: Upload reconciliation runs independently of Redis and off the upload path.
  setImmediate(() => void run()).unref()
}

export function startQueue() {
  startAutomation()
  const host = aiConfig.redisHost
  if (host === undefined || host === '' || queue || brokerStarting) return
  brokerStarting = true
  void startBroker(host).catch(offline).finally(() => { brokerStarting = false })
}

async function startBroker(host: string) {
  const [{ Queue, QueueEvents, Worker }, { StandaloneConnector }] = await Promise.all([
    import('bullmq'),
    import('ioredis/built/connectors/index.js'),
  ])
  const name = 'nine-drive-index-v1'
  // WHY: Share in-flight DNS lookups to avoid saturating libuv threads during a broker outage.
  const resolveHost = () => lookup(host).finally(() => { resolving = undefined })
  let resolving: ReturnType<typeof resolveHost> | undefined
  class BrokerConnector extends StandaloneConnector {
    constructor() { super({ port: 6379 }) }
    override async connect(emit: Parameters<InstanceType<typeof StandaloneConnector>['connect']>[0]) {
      const { address, family } = await (resolving ??= resolveHost())
      this.options = { ...this.options, host: address, family }
      return await super.connect(emit)
    }
  }
  const connection = { host, port: 6379, connectTimeout: 2500, Connector: BrokerConnector }
  const producer = new Queue(name, { connection: { ...connection, enableOfflineQueue: false, maxRetriesPerRequest: 1 }, streams: { events: { maxLen: 1000 } } })
  const events = new QueueEvents(name, { connection })
  const consumer = new Worker(name, async job => {
    if (job.name === 'maintenance') await reapExpiredJobLeases()
  }, { connection, concurrency: 1 })
  queue = producer
  producer.on('error', offline)
  events.on('error', offline)
  consumer.on('error', offline)
  consumer.on('failed', () => console.warn('{"event":"ai_scheduler_task_failed"}'))
  events.on('completed', wake)
  void producer.client.then(client => {
    const schedule = () => {
      void producer.upsertJobScheduler('maintenance', { every: 60_000 }, {
        name: 'maintenance', data: {}, opts: { removeOnComplete: true, removeOnFail: 10 },
      }).then(() => { degraded = false }).catch(offline)
    }
    client.on('ready', schedule)
    if (client.status === 'ready') schedule()
  }).catch(offline)
}
