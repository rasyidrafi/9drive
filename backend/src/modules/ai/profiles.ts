import {
  getProfile, loadProfileCatalog, profileDigest, profileId, profiles, type ProfileSpec, withProfileId,
} from './profile-catalog.js'
import { profileDescriptor } from './profile-spec.js'

export { findProfile, getProfile, loadProfileCatalog, profileDigest, profileId, profiles, type ProfileSpec } from './profile-catalog.js'

type ProfileRow = { id: string; task: string; modelId: string; modelRevision: string; spec: unknown; specDigest: string }
let historical = new Map<string, ProfileSpec>()

export function historicalProfile(id: string): ProfileSpec | undefined {
  const stored = historical.get(id)
  return stored && (getProfile(id) ?? stored)
}

export function allProfiles(): ProfileSpec[] {
  const byId = new Map(historical)
  for (const spec of profiles()) byId.set(spec.id, spec)
  return [...byId.values()]
}

function profileRow({ id, ...spec }: ProfileSpec) {
  const { task, modelId, modelRevision } = spec
  return { id, task, modelId, modelRevision, spec, specDigest: profileDigest(spec) }
}

function validateProfileRow(row: ProfileRow) {
  const descriptor = profileDescriptor.safeParse(row.spec)
  if (!descriptor.success) {
    throw new Error(`Unsupported stored AI profile ${row.id}. Stop the cutover and review backend/scripts/edgeface-backfill-dry-run.sql.`)
  }
  const spec = withProfileId(descriptor.data)
  if (spec.id !== row.id || spec.id !== profileId(row) || profileDigest(spec) !== row.specDigest) {
    throw new Error(`Inconsistent stored AI profile ${row.id}.`)
  }
  return spec
}

function validateCatalog(rows: ProfileRow[], active: ProfileSpec[]) {
  const stored = new Map(rows.map(row => [row.id, validateProfileRow(row)]))
  for (const current of active) {
    const previous = stored.get(current.id)
    if (!previous || profileDigest(previous) !== profileDigest(current)) {
      throw new Error(`Absent or conflicting stored AI spec for profile ${current.id}.`)
    }
  }
  return stored
}

// WHY: Ignore unused catalog rows, but never silently skip profiles with data.
function referencedCatalog(active: ProfileSpec[]) {
  return { where: { retiredAt: null, OR: [
    { id: { in: active.map(profile => profile.id) } },
    { owners: { some: {} } }, { grants: { some: {} } }, { jobs: { some: {} } }, { results: { some: {} } },
  ] } }
}

// WHY: Removing or changing active descriptors must not rewrite persisted profile history.
export async function syncProfiles(): Promise<void> {
  await loadProfileCatalog()
  const active = profiles()
  const { prisma } = await import('../../config/prisma.js')
  historical = await prisma.$transaction(async tx => {
    const rows = active.sort((left, right) => left.id.localeCompare(right.id)).map(profileRow)
    if (rows.length > 0) await tx.aiProfile.createMany({ data: rows, skipDuplicates: true })
    return validateCatalog(await tx.aiProfile.findMany(referencedCatalog(active)), active)
  })
}

export async function loadHistoricalProfiles(): Promise<void> {
  await loadProfileCatalog()
  const active = profiles()
  const { prisma } = await import('../../config/prisma.js')
  historical = validateCatalog(await prisma.aiProfile.findMany(referencedCatalog(active)), active)
}
