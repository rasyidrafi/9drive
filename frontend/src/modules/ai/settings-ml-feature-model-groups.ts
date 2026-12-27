import type { Builtins, ImageWorker, ModelAgnosticTask } from './machine-learning'

export type WorkerEntry = { worker: ImageWorker; status: string; builtin: boolean }
type ModelGroup = { label: string; revision: string; workers: Map<string, WorkerEntry> }
type GroupInput = { task: ModelAgnosticTask; entries: readonly WorkerEntry[]; builtins: Builtins | null }

function modelLabel({ builtins, task, modelId, modelRevision }: Pick<GroupInput, 'builtins' | 'task'> & { modelId: string; modelRevision: string }) {
  const local = builtins?.local.find(worker => worker.task === task && worker.modelId === modelId && worker.modelRevision === modelRevision && worker.modelName !== '')
  return local?.modelName ?? modelId
}

export function groupFeatureWorkers({ entries, builtins, task }: GroupInput) {
  const models = new Map<string, ModelGroup>()
  const unreported: ModelGroup = { label: 'Model not reported', revision: '', workers: new Map() }
  for (const entry of entries) {
    const grants = entry.worker.grants.filter(grant => grant.task === task && Boolean(grant.modelId))
    if (grants.length === 0) unreported.workers.set(entry.worker.id, entry)
    for (const { modelId, modelRevision } of grants) {
      const key = JSON.stringify([modelId, modelRevision])
      const group = models.get(key) ?? { label: modelLabel({ builtins, task, modelId, modelRevision }), revision: modelRevision, workers: new Map() }
      group.workers.set(entry.worker.id, entry)
      models.set(key, group)
    }
  }
  const groups = Array.from(models, ([key, group]) => ({ key, ...group }))
  if (unreported.workers.size > 0) groups.push({ key: 'unreported', ...unreported })
  return { modelCount: models.size, groups }
}

export type FeatureModelGroups = ReturnType<typeof groupFeatureWorkers>
