import { prisma } from '../../config/prisma.js'
import { resolveGalleryCovers } from '../media/thumbnail-batch.js'
import { replicaSettings, type ReplicaSettings } from './config.js'
import { maxBatch, type ReplicaClass, type Resolver, type Target } from './contract.js'
import { ReplicaDisk } from './disk.js'
import { createPrismaReplicaQueueStore } from './ingress-store.js'
import { startReplicaIngress } from './ingress.routes.js'
import { startReplicaMaintenance } from './maintenance.js'
import { hintReplica, installReplicaDisk, installReplicaQueue } from './service.js'

let resolvePeople: Resolver | undefined

export function registerPeopleReplicas(resolve: Resolver) {
  resolvePeople = resolve
}

async function resolveTargets(targets: Target[]) {
  const first = targets.at(0)
  if (!first) return []
  const { kind, userId } = first
  if (targets.length > maxBatch || targets.some(item => item.kind !== kind || item.userId !== userId))
    throw new Error('Invalid thumbnail scope')
  const resolve = kind === 'gallery' ? resolveGalleryCovers : resolvePeople
  if (!resolve) throw new Error('People is unavailable')
  return await prisma.$transaction(db => resolve({ db, scope: { userId }, targets }), { isolationLevel: 'RepeatableRead' })
}

async function openDisk(settings: ReplicaSettings, kind: ReplicaClass) {
  const { read, write, bytes } = kind === 'gallery' ? settings.gallery : settings.people
  if (settings.root === undefined || (!read && !write) || (kind === 'people' && !resolvePeople)) return
  try {
    return await ReplicaDisk.create({ root: settings.root, kind, budget: { bytes, floor: settings.floor } })
  } catch {
    console.warn(JSON.stringify({ event: 'thumbnail_storage_unavailable', kind }))
    return
  }
}

function hasWritableDisk(disks: Map<ReplicaClass, ReplicaDisk>, settings: ReplicaSettings) {
  return (disks.has('gallery') && settings.gallery.write) || (disks.has('people') && settings.people.write)
}

export async function startThumbnailReplicas(settings = replicaSettings()) {
  const disks = new Map<ReplicaClass, ReplicaDisk>()
  const stop: (() => void)[] = []
  for (const kind of ['gallery', 'people'] as const) {
    const disk = await openDisk(settings, kind)
    if (!disk) continue
    disks.set(kind, disk)
    stop.push(installReplicaDisk(disk, kind === 'gallery' ? settings.gallery : settings.people))
  }
  const options = { settings, resolve: resolveTargets, disk: (kind: ReplicaClass) => disks.get(kind) }
  if (hasWritableDisk(disks, settings)) {
    try {
      stop.push(await startReplicaIngress({ ...options, enqueueSource: installReplicaQueue, store: createPrismaReplicaQueueStore() }))
    } catch {
      console.warn('{"event":"thumbnail_ingress_unavailable"}')
    }
  }
  if (disks.size) stop.push(startReplicaMaintenance({ ...options, hint: target => hintReplica(target, 'bulk') }))
  return () => { for (const cleanup of stop.reverse()) cleanup() }
}
