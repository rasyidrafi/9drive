import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'

const mib = 1_048_576
const maxMiB = 1_048_576
const defaultGalleryMiB = 384
const defaultPeopleMiB = 128
const defaultFreeMiB = 2048
const minPort = 1024
const maxPort = 65535
const defaultPort = 9418
const maxWorkerListLength = 4096
const workerId = /^[A-Za-z0-9_-]{1,36}$/
const flag = z.enum(['true', 'false']).default('false').transform(value => value === 'true')
const budget = z.coerce.number().int().positive().max(maxMiB)
const settings = z.object({
  THUMBNAIL_REPLICA_ROOT: z.string().refine(value => isAbsolute(value) && resolve(value) === value && value !== '/').optional(),
  THUMBNAIL_GALLERY_READ: flag,
  THUMBNAIL_GALLERY_WRITE: flag,
  THUMBNAIL_PEOPLE_READ: flag,
  THUMBNAIL_PEOPLE_WRITE: flag,
  THUMBNAIL_GALLERY_MIB: budget.default(defaultGalleryMiB),
  THUMBNAIL_PEOPLE_MIB: budget.default(defaultPeopleMiB),
  THUMBNAIL_FREE_MIB: budget.default(defaultFreeMiB),
  THUMBNAIL_REPLICA_PORT: z.coerce.number().int().min(minPort).max(maxPort).default(defaultPort),
  THUMBNAIL_REPLICA_WORKERS: z.string().max(maxWorkerListLength).refine(value => value.split(',').every(id => workerId.test(id))).optional(),
  THUMBNAIL_HYDRATE_EXISTING: flag,
})

function validateRequirements(options: { root: string | undefined; enabled: boolean; writable: boolean; workers: Set<string> }) {
  if (options.root === undefined && options.enabled) throw new Error('Missing private thumbnail storage')
  if (options.writable && !options.workers.size) throw new Error('Missing trusted thumbnail workers')
}

export function replicaSettings(input: NodeJS.ProcessEnv = process.env) {
  const parsed = settings.safeParse(input)
  if (!parsed.success) throw new Error('Invalid thumbnail replica configuration')
  const values = parsed.data
  const gallery = { read: values.THUMBNAIL_GALLERY_READ, write: values.THUMBNAIL_GALLERY_WRITE, bytes: values.THUMBNAIL_GALLERY_MIB * mib }
  const people = { read: values.THUMBNAIL_PEOPLE_READ, write: values.THUMBNAIL_PEOPLE_WRITE, bytes: values.THUMBNAIL_PEOPLE_MIB * mib }
  const root = values.THUMBNAIL_REPLICA_ROOT
  const workers = new Set(values.THUMBNAIL_REPLICA_WORKERS?.split(','))
  const enabled = gallery.read || gallery.write || people.read || people.write
  validateRequirements({ root, enabled, writable: gallery.write || people.write, workers })
  return { root, gallery, people, workers, floor: values.THUMBNAIL_FREE_MIB * mib,
    port: values.THUMBNAIL_REPLICA_PORT, hydrate: values.THUMBNAIL_HYDRATE_EXISTING }
}

export type ReplicaSettings = ReturnType<typeof replicaSettings>
