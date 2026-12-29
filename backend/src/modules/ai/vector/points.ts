import { createHash } from 'node:crypto'
import { getProfile, historicalProfile, type ProfileSpec } from '../profiles.js'
import { validFrameReferences, resultSchema, validateProfileResult } from '../tasks.js'
import type { Point, Source, Space } from './types.js'

const collectionPrefix = 'nine_vector_'
const HEX_RADIX = 16
const UUID_VARIANT_NIBBLE = 16
const UUID_VARIANT_PAYLOAD_MASK = 0b0011
const UUID_RFC_VARIANT_BITS = 0b1000
const SHA256_UUID_PREFIX = /^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

type Profile = Pick<Source, 'task' | 'modelId' | 'modelRevision'>
function profileTuple({ task, modelId, modelRevision }: Profile) {
  return [task, modelId, modelRevision]
}

export function profileSpace(profile: ProfileSpec): Space {
  const { id: profileId, task, modelId, modelRevision, dimension } = profile
  return {
    profileId, task, modelId, modelRevision, dimension,
    collection: collectionPrefix + sha256(JSON.stringify([...profileTuple(profile), dimension, profile.metric])),
  }
}

export function findSpace(spaces: Space[], source: Profile & { profileId: string }): Space | undefined {
  return spaces.find(
    (space) =>
      space.profileId === source.profileId && space.task === source.task &&
      space.modelId === source.modelId &&
      space.modelRevision === source.modelRevision,
  )
}

export function vectorPointId(resultId: string, slot: number): string {
  const hex = sha256(JSON.stringify(['nine-vector-point', resultId, slot]))
  // DESIGN: RFC 9562 UUIDv8 uses custom SHA-256 bits with explicit version and variant bits.
  const variant = (
    (Number.parseInt(hex.charAt(UUID_VARIANT_NIBBLE), HEX_RADIX) & UUID_VARIANT_PAYLOAD_MASK) |
    UUID_RFC_VARIANT_BITS
  ).toString(HEX_RADIX)
  return hex.replace(SHA256_UUID_PREFIX, `$1-$2-8$3-${variant}$4-$5`)
}

function normalize(vector: number[], dimension: number): number[] {
  if (vector.length !== dimension) throw new Error('Invalid vector dimension')
  let scale = 0
  for (const component of vector) {
    if (!Number.isFinite(component)) throw new Error('Invalid vector component')
    scale = Math.max(scale, Math.abs(component))
  }
  if (scale === 0) throw new Error('Invalid zero vector')

  // WHY: Scaling first avoids overflow and rounding a subnormal norm before division.
  const scaled = vector.map((component) => component / scale)
  const norm = Math.hypot(...scaled)
  return scaled.map((component) => component / norm || 0)
}

function validateProvenance(fields: Pick<Source, 'fileId' | 'profileId'> & { resultId: string; ownerId: string }) {
  if (!Object.values(fields).every((id) => typeof id === 'string' && id.length > 0)) {
    throw new Error('Invalid vector provenance')
  }
}

export function derivePoints(space: Space, source: Source): Point[] {
  if (!findSpace([space], source)) throw new Error('Incompatible vector space')
  const { task, dimension } = space
  const profile = historicalProfile(space.profileId) ?? getProfile(space.profileId)
  if (!profile || profileSpace(profile).collection !== space.collection || profile.dimension !== dimension) {
    throw new Error('Invalid vector space')
  }
  const { id: resultId, userId: ownerId, fileId, profileId } = source
  validateProvenance({ resultId, ownerId, fileId, profileId })

  const parsed = resultSchema.safeParse(source.result)
  if (!parsed.success || parsed.data.task !== task) throw new Error('Invalid vector result')
  validateProfileResult(profile, parsed.data)
  if (!validFrameReferences(parsed.data, { frameDigests: source.frameDigests, profile })) throw new Error('Invalid vector frame manifest')

  // WHY: Schema field order makes fingerprints independent of MySQL object key order.
  const { json } = parsed.data
  const fingerprint = sha256(
    JSON.stringify([resultId, ownerId, fileId, profileId, ...profileTuple(source), dimension, json]),
  )
  const vectors =
    task === 'image.embedding'
      ? [(JSON.parse(json) as { vector: number[] }).vector]
      : (JSON.parse(json) as { faces: { vector: number[] }[] }).faces.map((face) => face.vector)

  return vectors.map((vector, slot) => ({
    id: vectorPointId(resultId, slot),
    payload: { ownerId, profileId, resultId, fileId, slot, fingerprint },
    vector: normalize(vector, dimension),
  }))
}
