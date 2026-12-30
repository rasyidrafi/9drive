import { maxBatch, type Cover, type ReplicaClass, type Target } from './contract.js'
import type { ReplicaDisk } from './disk.js'

type Options = {
  disk: (kind: ReplicaClass) => ReplicaDisk | undefined
  resolve: (targets: Target[]) => Promise<(Cover | undefined)[]>
  stopped?: () => boolean
  now?: () => number
}
type Candidate = { revision: string; target: Target }
const sweepCooldownMs = 1_800_000

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function identity(disk: ReplicaDisk, revision: string) {
  try { return await disk.identity(revision) } catch (error) {
    if (error instanceof SyntaxError || isMissing(error)) return undefined
    throw error
  }
}

async function collect({ disk, cursor, stopped }: { disk: ReplicaDisk; cursor: Iterator<string>; stopped: () => boolean }) {
  const groups = new Map<string, Candidate[]>()
  for (let count = 0; count < maxBatch && !stopped(); count++) {
    const next = cursor.next()
    if (next.done) return { groups, done: true }
    try {
      const target = await identity(disk, next.value)
      if (stopped()) break
      if (!target || target.kind !== disk.kind) {
        await disk.remove(next.value).catch(() => undefined)
      } else {
        const group = groups.get(target.userId) ?? []
        group.push({ revision: next.value, target })
        groups.set(target.userId, group)
      }
    } catch { /* WHY: An I/O error is not proof of corruption. */ }
  }
  return { groups, done: false }
}

async function reauthorize({ disk, group, options }: { disk: ReplicaDisk; group: Candidate[]; options: Options }) {
  try {
    const covers = await options.resolve(group.map(item => item.target))
    if (covers.length !== group.length || options.stopped?.()) return
    for (const [index, item] of group.entries()) {
      if (options.stopped?.()) return
      const cover = covers.at(index)
      if (!cover || cover.revision !== item.revision) await disk.remove(item.revision).catch(() => undefined)
    }
  } catch { /* WHY: Database errors do not revoke copies. */ }
}

export function createSweep(options: Options) {
  const nextTraversal = new Map<ReplicaClass, number>()
  const now = options.now ?? Date.now
  const stopped = options.stopped ?? (() => false)
  const cursors = new Map<ReplicaClass, Iterator<string>>()
  async function sweepKind(kind: ReplicaClass) {
    const disk = options.disk(kind)
    if (!disk) { cursors.delete(kind); return }
    if (!cursors.has(kind) && (nextTraversal.get(kind) ?? 0) > now()) return
    const cursor = cursors.get(kind) ?? disk.revisions()
    cursors.set(kind, cursor)
    const { groups, done } = await collect({ disk, cursor, stopped })
    if (done) { cursors.delete(kind); nextTraversal.set(kind, now() + sweepCooldownMs) }
    for (const group of groups.values()) {
      if (stopped()) return
      await reauthorize({ disk, group, options })
    }
  }
  return async () => {
    for (const kind of ['people', 'gallery'] as const) {
      if (stopped()) return
      await sweepKind(kind)
    }
  }
}
