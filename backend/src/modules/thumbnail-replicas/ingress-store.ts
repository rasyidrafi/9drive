import { prisma } from '../../config/prisma.js'
import type { Cover, ReplicaClass, Target } from './contract.js'

export type StoredLease = {
  hash: string
  expiresAt: number
  workerId: string
  credentialHash: string
  revision: string
  task: Cover['task']
  receipt: { key: string; bytes: number; digest: string; mime: 'image/webp' }
}

export type StoredQueueEntry = {
  target: Target
  bulk: boolean
  readyAt: number
  attempts: number
  lease?: StoredLease
}

/* WHY: The ingress queue and its leases live in MySQL so pending copies and in-flight leases
 * survive API restarts and deploys. The in-memory queue remains the runtime index; this store
 * is its durable journal and is optional in unit tests that inject no store. */
export type ReplicaQueueStore = {
  load: () => Promise<StoredQueueEntry[]>
  put: (entry: StoredQueueEntry) => Promise<void>
  clearLease: (target: Target) => Promise<void>
  remove: (target: Target) => Promise<void>
}

function identity(target: Target) {
  return {
    userId: target.userId,
    kind: target.kind,
    targetId: target.id,
    frame: target.frame ?? -1,
    ignored: !!target.ignored,
  }
}

function leaseData(lease: StoredLease) {
  return {
    leaseHash: lease.hash,
    leaseExpiresAt: new Date(lease.expiresAt),
    leaseWorkerId: lease.workerId,
    leaseCredentialHash: lease.credentialHash,
    coverRevision: lease.revision,
    coverTask: lease.task,
    receiptKey: lease.receipt.key,
    receiptBytes: lease.receipt.bytes,
    receiptDigest: lease.receipt.digest,
  }
}

const noLease = {
  leaseHash: null,
  leaseExpiresAt: null,
  leaseWorkerId: null,
  leaseCredentialHash: null,
  coverRevision: null,
  coverTask: null,
  receiptKey: null,
  receiptBytes: null,
  receiptDigest: null,
}

type QueueRow = {
  userId: string; kind: string; targetId: string; frame: number; ignored: boolean
  priority: number; readyAt: Date; attempts: number
  leaseHash: string | null; leaseExpiresAt: Date | null; leaseWorkerId: string | null
  leaseCredentialHash: string | null; coverRevision: string | null; coverTask: string | null
  receiptKey: string | null; receiptBytes: number | null; receiptDigest: string | null
}

function storedLease(row: QueueRow): StoredLease | undefined {
  const fields = [row.leaseHash, row.leaseExpiresAt, row.leaseWorkerId, row.leaseCredentialHash,
    row.coverRevision, row.coverTask, row.receiptKey, row.receiptBytes, row.receiptDigest]
  if (fields.some(field => field === null)) return undefined
  return {
    hash: row.leaseHash as string,
    expiresAt: (row.leaseExpiresAt as Date).getTime(),
    workerId: row.leaseWorkerId as string,
    credentialHash: row.leaseCredentialHash as string,
    revision: row.coverRevision as string,
    task: row.coverTask as Cover['task'],
    receipt: { key: row.receiptKey as string, bytes: row.receiptBytes as number, digest: row.receiptDigest as string, mime: 'image/webp' },
  }
}

function entryFromRow(row: QueueRow): StoredQueueEntry {
  const target: Target = {
    userId: row.userId,
    kind: row.kind as ReplicaClass,
    id: row.targetId,
    ...(row.frame >= 0 ? { frame: row.frame } : {}),
    ...(row.ignored ? { ignored: true } : {}),
  }
  const entry: StoredQueueEntry = { target, bulk: row.priority === 1, readyAt: row.readyAt.getTime(), attempts: row.attempts }
  const lease = storedLease(row)
  if (lease !== undefined) entry.lease = lease
  return entry
}

export function createPrismaReplicaQueueStore(): ReplicaQueueStore {
  const queue = prisma.thumbnailReplicaQueue
  return {
    async load() {
      const rows = await queue.findMany({ orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }] })
      return rows.map(entryFromRow)
    },
    async put(entry) {
      const data = { priority: entry.bulk ? 1 : 0, readyAt: new Date(entry.readyAt), attempts: entry.attempts }
      await queue.upsert({
        where: { userId_kind_targetId_frame_ignored: identity(entry.target) },
        create: { ...identity(entry.target), ...data, ...(entry.lease ? leaseData(entry.lease) : noLease) },
        update: { ...data, ...(entry.lease ? leaseData(entry.lease) : {}) },
      })
    },
    async clearLease(target) {
      await queue.updateMany({ where: identity(target), data: noLease })
    },
    async remove(target) {
      await queue.deleteMany({ where: identity(target) })
    },
  }
}
