import { createHash } from 'node:crypto'
import { z } from 'zod'
import { grantSchema, resultSchema } from '../tasks.js'
import type { Point, Source, Space } from './types.js'

const collectionPrefix = 'nine_vector_'
// WHY: Match the result size limits for the two vector result schemas.
const MAX_IMAGE_DIMENSION = 2048
const MAX_FACE_DIMENSION = 512
const maxDimension = new Map<string, number>([
  ['image.embedding', MAX_IMAGE_DIMENSION],
  ['face.analysis', MAX_FACE_DIMENSION],
])
const MAX_SPACES = 32
const HEX_RADIX = 16
const UUID_VARIANT_NIBBLE = 16
const UUID_VARIANT_PAYLOAD_MASK = 0b0011
const UUID_RFC_VARIANT_BITS = 0b1000
const SHA256_UUID_PREFIX = /^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/

function isValidDimension(task: string, dimension: number) {
  const max = maxDimension.get(task)
  return max !== undefined && Number.isInteger(dimension) && dimension >= 1 && dimension <= max
}
const spaceSchema = grantSchema
  .extend({
    task: z.enum(['image.embedding', 'face.analysis']),
    dimension: z.number().int().min(1),
  })
  .refine((space) => isValidDimension(space.task, space.dimension))
const spacesSchema = z.array(spaceSchema).min(1).max(MAX_SPACES)

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

type Profile = Pick<Source, 'task' | 'modelId' | 'modelRevision'>
function profileTuple({ task, modelId, modelRevision }: Profile) {
  return [task, modelId, modelRevision]
}

export function parseSpaces(value: unknown): Space[] {
  const parsed = spacesSchema.safeParse(value)
  if (!parsed.success) throw new Error('Invalid vector spaces configuration')

  const profiles = new Set<string>()
  return parsed.data.map((space) => {
    const profile = profileTuple(space)
    const key = JSON.stringify(profile)
    // WHY: A job has no configured dimension of its own, so its profile must be unambiguous.
    if (profiles.has(key)) throw new Error('Invalid vector spaces configuration')
    profiles.add(key)
    return {
      ...space,
      collection: collectionPrefix + sha256(JSON.stringify([...profile, space.dimension])),
    }
  })
}

export function findSpace(spaces: Space[], source: Profile): Space | undefined {
  return spaces.find(
    (space) =>
      space.task === source.task &&
      space.modelId === source.modelId &&
      space.modelRevision === source.modelRevision,
  )
}

function pointId(jobId: string, slot: number): string {
  const hex = sha256(JSON.stringify(['nine-vector-point', jobId, slot]))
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

export function derivePoints(space: Space, source: Source): Point[] {
  if (!findSpace([space], source)) throw new Error('Incompatible vector space')
  const { task, dimension } = space
  if (!isValidDimension(task, dimension)) {
    throw new Error('Invalid vector space')
  }
  const { id: jobId, userId: ownerId, fileId } = source
  if (![jobId, ownerId, fileId].every((id) => typeof id === 'string' && id.length > 0)) {
    throw new Error('Invalid vector provenance')
  }

  const parsed = resultSchema.safeParse(source.result)
  if (!parsed.success || parsed.data.task !== task) throw new Error('Invalid vector result')

  // WHY: Schema field order makes fingerprints independent of MySQL object key order.
  const { json } = parsed.data
  const fingerprint = sha256(
    JSON.stringify([jobId, ownerId, fileId, ...profileTuple(source), dimension, json]),
  )
  const vectors =
    task === 'image.embedding'
      ? [(JSON.parse(json) as { vector: number[] }).vector]
      : (JSON.parse(json) as { faces: { vector: number[] }[] }).faces.map((face) => face.vector)

  // WHY: One invalid detection must not renumber or suppress valid sibling slots.
  return vectors.flatMap((vector, slot) => {
    if (
      task === 'face.analysis' &&
      (vector.length !== dimension || vector.every((component) => component === 0))
    )
      return []
    return [
      {
        id: pointId(jobId, slot),
        payload: { ownerId, jobId, fileId, slot, fingerprint },
        vector: normalize(vector, dimension),
      },
    ]
  })
}
