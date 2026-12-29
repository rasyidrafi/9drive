import { compressionTasks } from '../compression/policy.js'
import { availableProcessingTasks } from './processing-store.js'
import { mediaTasks } from '../media/types.js'

export type WorkerV2Family = 'media' | 'compression' | 'ai' | 'processing'
export const AI_SCHEMA_VERSION = 4

export type WorkerV2Namespace = {
  mount: string
  auth: string
  leaseHeader: string
  optional: boolean
  available: boolean
}

export type WorkerV2Task = {
  task: string
  namespace: WorkerV2Family
}

export type WorkerV2Discovery = {
  protocolVersion: 2
  namespaces: Record<Exclude<WorkerV2Family, 'ai'>, WorkerV2Namespace> & {
    ai: WorkerV2Namespace & { aiSchemaVersion: typeof AI_SCHEMA_VERSION }
  }
  tasks: WorkerV2Task[]
}

function taskEntries(namespace: WorkerV2Family, names: readonly string[]): WorkerV2Task[] {
  return names.map(task => ({ task, namespace }))
}

export function workerV2Discovery(
  { aiTasks }: { aiTasks?: readonly string[] } = {},
): WorkerV2Discovery {
  const aiAvailable = aiTasks !== undefined
  return {
    protocolVersion: 2,
    namespaces: {
      media: {
        mount: '/worker/v2/media',
        auth: 'media-worker-bearer',
        leaseHeader: 'X-Worker-Lease',
        optional: false,
        available: true,
      },
      compression: {
        mount: '/worker/v2/compression',
        auth: 'compression-worker-bearer',
        leaseHeader: 'X-Worker-Lease',
        optional: false,
        available: true,
      },
      processing: {
        mount: '/worker/v2/processing',
        auth: 'processing-worker-bearer',
        leaseHeader: 'X-Worker-Lease',
        optional: false,
        available: true,
      },
      ai: {
        mount: '/worker/v2/ai',
        aiSchemaVersion: AI_SCHEMA_VERSION,
        auth: 'ai-worker-session',
        leaseHeader: 'X-Worker-Lease',
        optional: true,
        available: aiAvailable,
      },
    },
    tasks: [
      ...taskEntries('media', mediaTasks),
      ...taskEntries('compression', compressionTasks),
      ...taskEntries('processing', availableProcessingTasks(aiAvailable)),
      ...(aiTasks === undefined ? [] : taskEntries('ai', aiTasks)),
    ],
  }
}
