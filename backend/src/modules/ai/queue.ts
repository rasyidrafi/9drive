import type { Queue } from 'bullmq'
import { reapExpiredJobLeases } from './job-service.js'

// Never mirror individual leases in Redis. A committed MySQL row is the job;
// the broker only carries coalesced notifications and periodic housekeeping.
// Polling and request-time lease recovery work on their own after a broker loss.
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
    const timer = setTimeout(done, Math.min(20_000, ms))
    waiters.add(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

let queue: Queue | undefined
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

export function startQueue() {
  const host = process.env.AI_REDIS_HOST
  if (!host || queue) return
  const { Queue, QueueEvents, Worker } = require('bullmq') as typeof import('bullmq')
  const name = 'nine-drive-index-v1'
  const connection = { host, port: 6379, connectTimeout: 2500 }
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
