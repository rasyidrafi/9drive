import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export async function startPeopleProcessor(origin: string, userId: string) {
  const { registerProcessingWorker } = await import('../../src/modules/workers/processing-admin-workers.js')
  const { ProcessingWorkerClient } = await import('../../src/modules/processing-worker/client.js')
  const { capabilityReport } = await import('../../src/modules/processing-worker/engines.js')
  const { processProcessingJob } = await import('../../src/modules/processing-worker/runner.js')
  const { prisma } = await import('../../src/config/prisma.js')
  const tasks = ['ai.preview', 'people.thumbnail', 'people.grouping'] as const
  const { token } = await registerProcessingWorker({ userId, name: 'Isolated preview worker', tasks: [...tasks] })
  const client = new ProcessingWorkerClient(origin + '/worker/v2/processing', token)
  const capabilities = capabilityReport({ tasks, concurrency: 1 })
  const signal = AbortSignal.timeout(45_000)
  await client.heartbeat(tasks, { signal, capabilities, concurrency: 1 })
  const executed: string[] = []
  let stop = false
  async function processQueue() {
    while (!stop) {
      const job = await client.claim(signal)
      if (!job) { await delay(35, undefined, { signal }); continue }
      executed.push(job.task)
      await processProcessingJob(client, { job, signal, options: { capabilities, acquireSlot: async () => async () => {} } })
      const saved = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
      assert.equal(saved.status, 'completed', 'failed processing task ' + job.task)
    }
  }
  const pending = processQueue()
  void pending.catch(() => undefined)
  return { executed, async close() { stop = true; await pending } }
}
