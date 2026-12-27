import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { aiConfig } from './config.js'
import { MAX_ACTIVE_PROFILES, profileDescriptor, type ProfileDescriptor } from './profile-spec.js'

export type ProfileSpec = ProfileDescriptor & { readonly id: string }
type Tuple = { task: string; modelId: string; modelRevision: string }

// WHY: The checkout and container resolve the same contract from both src and dist.
const manifestPath = resolve(__dirname, '../../../../contracts/ai/profiles.json')
const catalogSchema = z.array(profileDescriptor).max(MAX_ACTIVE_PROFILES)
let builtins: ProfileDescriptor[] | undefined
let configured: { additional: string; byId: Map<string, ProfileSpec> } | undefined

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function profileId({ task, modelId, modelRevision }: Tuple) {
  return sha256(JSON.stringify([task, modelId, modelRevision]))
}

function sortedJsonKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => {
    if (left === right) return 0
    return left < right ? -1 : 1
  }))
}

// DESIGN: Hash compact UTF-8 JSON with sorted keys and manifest array order; omit mutable operational metadata.
export function profileDigest({ id: _id, label: _label, peoplePolicy: _peoplePolicy, ...descriptor }: ProfileDescriptor & { id?: string }) {
  return sha256(JSON.stringify(descriptor, sortedJsonKeys))
}

export function withProfileId(descriptor: ProfileDescriptor): ProfileSpec {
  return Object.freeze({ id: profileId(descriptor), ...descriptor })
}

function parseCatalog(json: string, source: 'manifest' | 'AI_PROFILES') {
  try {
    return catalogSchema.parse(JSON.parse(json))
  } catch {
    throw new Error(`Invalid AI profile ${source}.`)
  }
}

function buildCatalog(builtinDescriptors: ProfileDescriptor[], additional: string) {
  const descriptors = [...builtinDescriptors, ...parseCatalog(additional, 'AI_PROFILES')]
  if (descriptors.length === 0) throw new Error('AI profile catalog is empty.')
  if (descriptors.length > MAX_ACTIVE_PROFILES) throw new Error('Too many active AI profiles.')
  const byId = new Map<string, ProfileSpec>()
  for (const descriptor of descriptors) {
    const spec = withProfileId(descriptor)
    if (byId.has(spec.id)) throw new Error(`Duplicate AI profile ID ${spec.id}.`)
    byId.set(spec.id, spec)
  }
  return byId
}

function approved() {
  if (!builtins) throw new Error('AI profile catalog has not been initialized.')
  const additional = aiConfig.additionalProfiles
  if (configured?.additional !== additional) configured = { additional, byId: buildCatalog(builtins, additional) }
  return configured.byId
}

export async function loadProfileCatalog(): Promise<void> {
  builtins ??= parseCatalog(await readFile(manifestPath, 'utf8'), 'manifest')
  approved()
}

export function profiles(): ProfileSpec[] {
  return [...approved().values()]
}

export function findProfile(tuple: Tuple): ProfileSpec | undefined {
  return getProfile(profileId(tuple))
}

export function getProfile(id: string): ProfileSpec | undefined {
  return approved().get(id)
}
