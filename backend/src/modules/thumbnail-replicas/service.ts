import type { Response } from 'express'
import { maxBatch, maxBatchBytes, type Cover, type ReplicaClass, type Target } from './contract.js'
import type { ReplicaDisk } from './disk.js'

type Tier = { disk: ReplicaDisk; read: boolean; write: boolean }
const tiers = new Map<ReplicaClass, Tier>()
type Enqueue = (target: Target, priority?: 'local' | 'bulk') => void
let enqueue: Enqueue | undefined

export function installReplicaDisk(disk: ReplicaDisk, options: { read: boolean; write: boolean }) {
  tiers.set(disk.kind, { disk, ...options })
  return () => { if (tiers.get(disk.kind)?.disk === disk) tiers.delete(disk.kind) }
}

export function installReplicaQueue(hint: Enqueue) {
  enqueue = hint
  return () => { if (enqueue === hint) enqueue = undefined }
}

export function hintReplica(target: Target, priority: 'local' | 'bulk' = 'local') {
  if (tiers.get(target.kind)?.write) enqueue?.(target, priority)
}

export function readsEnabled(kind: ReplicaClass) {
  return tiers.get(kind)?.read === true
}

export function localAvailable(cover: Cover) {
  const tier = tiers.get(cover.target.kind)
  return !!tier?.read && tier.disk.has(cover)
}

export async function readLocal(cover: Cover) {
  const tier = tiers.get(cover.target.kind)
  const bytes = tier?.read ? await tier.disk.read(cover) : undefined
  if (!bytes) hintReplica(cover.target)
  return bytes
}

type Batch = (Cover | undefined)[]

export async function readBatch(covers: Batch, recheck: () => Promise<Batch>) {
  if (covers.length > maxBatch) throw new Error('Too many thumbnails')
  let remaining = maxBatchBytes
  const bodies = await Promise.all(covers.map(async cover => {
    if (!cover || cover.artifact.receipt.bytes > remaining) return undefined
    remaining -= cover.artifact.receipt.bytes
    return await readLocal(cover)
  }))
  if (!bodies.some(Boolean)) return bodies
  const current = await recheck()
  return bodies.map((body, index) => current.at(index)?.revision === covers.at(index)?.revision ? body : undefined)
}

export function sendBinary(res: Response, bodies: (Buffer | undefined)[]) {
  if (res.destroyed) return
  const width = Uint32Array.BYTES_PER_ELEMENT
  const sizes = Buffer.alloc(width * bodies.length)
  const parts: Buffer[] = [sizes]
  let total = sizes.length
  for (const [index, bytes] of bodies.entries()) {
    if (!bytes) continue
    sizes.writeUInt32BE(bytes.length, index * width)
    parts.push(bytes)
    total += bytes.length
  }
  if (bodies.length > maxBatch || total > maxBatchBytes + sizes.length) throw new Error('Thumbnail batch too large')
  res.set({ 'Cache-Control': 'private, no-store', 'Content-Type': 'application/octet-stream', 'Content-Length': String(total),
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }).end(Buffer.concat(parts, total))
}
