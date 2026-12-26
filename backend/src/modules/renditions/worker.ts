import { runRenditionWorker } from './worker-loop.js'

export type { WorkerDependencies } from './worker-types.js'
export { processRenditionJob } from './worker-job.js'
export { nextRenditionJob, recoverRunningJobs } from './worker-schedule.js'
export { runRenditionWorker }

if (require.main === module) {
  const kind = process.argv[2]
  if (kind !== 'image' && kind !== 'video') {
    console.error('Usage: node dist/modules/renditions/worker.js image|video')
    process.exitCode = 2
  } else {
    const controller = new AbortController()
    process.once('SIGTERM', () => controller.abort())
    process.once('SIGINT', () => controller.abort())
    runRenditionWorker(kind, controller.signal).catch(() => {
      console.error('[renditions] worker could not start')
      process.exitCode = 1
    })
  }
}
