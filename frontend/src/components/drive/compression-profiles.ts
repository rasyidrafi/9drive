import type { CompressionProfile, ProfileWorker, WorkerChoice } from './compression'

export type { CompressionProfile, ProfileWorker, WorkerChoice } from './compression'

export function profilesFor(worker: ProfileWorker): CompressionProfile[] {
  if (!worker.tasks.includes('video.compress')) return [{ id: 'default', title: 'Default', description: 'Standard image compression.' }]
  return worker.profiles && worker.profiles.length > 0 ? worker.profiles : [{ id: 'default', title: 'Default', description: 'Use the video settings configured on the worker.' }]
}

export function orderedWorkers(workers: ProfileWorker[], preferences: WorkerChoice[] = []) {
  const remaining = new Map(workers.filter(worker => worker.id !== 'builtin').map(worker => [worker.id, worker]))
  const ordered: { worker: ProfileWorker; choice: WorkerChoice }[] = []
  for (const choice of preferences) {
    const worker = remaining.get(choice.workerId)
    if (worker) ordered.push({ worker, choice })
    remaining.delete(choice.workerId)
  }
  for (const worker of remaining.values()) ordered.push({ worker, choice: { workerId: worker.id, profileId: 'default' } })
  return ordered
}
