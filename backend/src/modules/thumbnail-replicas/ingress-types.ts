import type { Cover, ReplicaClass, Target } from './contract.js'
import type { ReplicaSettings } from './config.js'
import type { ReplicaDisk } from './disk.js'
import type { ReplicaQueueStore } from './ingress-store.js'

export type IngressOptions = {
  settings: ReplicaSettings
  enqueueSource: (hint: (target: Target, priority?: 'local' | 'bulk') => void) => () => void
  resolve: (targets: Target[]) => Promise<(Cover | undefined)[]>
  disk: (kind: ReplicaClass) => ReplicaDisk | undefined
  store?: ReplicaQueueStore
}
export type Worker = { id: string; userId: string; credentialHash: string; grants: unknown; processingGrants: unknown }
export type Entry = { target: Target; ready: number; attempts: number; bulk: boolean }
export type Lease = { entry: Entry; cover: Cover; worker: Worker; expires: number }
export function targetKey(target: Target) {
  return JSON.stringify([target.userId, target.kind, target.id, target.frame ?? null, !!target.ignored])
}
