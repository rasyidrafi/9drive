import { z } from 'zod'
import { MAX_INPUT_FRAMES } from './input-rendition.js'

export const MAX_EMBEDDING_COMPONENTS = 2048
export const MAX_FACES = 16
export const MAX_ACTIVE_PROFILES = 32
const MAX_PROFILE_ARTIFACTS = 16
const MAX_PROFILE_LABEL_LENGTH = 80

export const modelPart = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}(?![\s\S])/)
const key = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/)
const artifacts = z.array(z.strictObject({
  key,
  sha256: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/),
}).readonly()).min(1).max(MAX_PROFILE_ARTIFACTS).refine(rows => new Set(rows.map(row => row.key)).size === rows.length).readonly()

const common = {
  modelId: modelPart,
  modelRevision: modelPart,
  label: z.string().min(1).max(MAX_PROFILE_LABEL_LENGTH).refine(value => value === value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)),
  dimension: z.int().min(1).max(MAX_EMBEDDING_COMPONENTS),
  metric: z.literal('cosine'),
  photo: z.literal(true),
  artifacts,
}

const face = z.strictObject({
  ...common,
  task: z.literal('face.analysis'),
  contract: z.literal('face-tracks-v1'),
  rendition: z.literal('preview-1536'),
  sampling: z.enum(['single-v1', 'face-diversity-v1']),
  maxFrames: z.int().min(1).max(MAX_INPUT_FRAMES),
  maxFaces: z.int().min(1).max(MAX_FACES),
  norm: z.literal('l2'),
  adapter: z.enum(['yunet-edgeface-s-gamma-v1', 'external']),
  video: z.boolean(),
  peoplePolicy: z.literal('edgeface-s-heuristic-v1').nullable(),
  releaseLock: z.literal('edgeface-release-v1').nullable(),
}).refine(row => (row.adapter === 'external') === (row.releaseLock === null))
  .refine(row => row.sampling === 'single-v1' ? row.maxFrames === 1 : row.video && row.maxFrames > 1)

const embedding = z.strictObject({
  ...common,
  task: z.literal('image.embedding'),
  contract: z.literal('image-vector-v1'),
  rendition: z.literal('preview-384'),
  sampling: z.literal('single-v1'),
  maxFrames: z.literal(1),
  maxFaces: z.literal(0),
  norm: z.enum(['l2', 'nonzero']),
  adapter: z.enum(['clip-vit-b32-v1', 'siglip2-cpu-v1', 'external']),
  video: z.literal(false),
  peoplePolicy: z.null(),
  releaseLock: z.null(),
})

export const profileDescriptor = z.discriminatedUnion('task', [face, embedding]).readonly()
export type ProfileDescriptor = z.infer<typeof profileDescriptor>
