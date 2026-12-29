import { z } from 'zod'

export const MAX_EMBEDDING_COMPONENTS = 2048
export const MAX_FACES = 16
export const MAX_ACTIVE_PROFILES = 32
export const MAX_ADAPTIVE_FACE_FRAMES = 12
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

type FaceModelTuple = { modelId: string; modelRevision: string }

export const adaptiveFaceModel = Object.freeze({
  modelId: 'nine-drive/yunet-edgeface-s-gamma',
  modelRevision: 'yunet23mar-edgeface-s-gamma-v2',
})

export function isAdaptiveFaceProfile({ modelId, modelRevision }: FaceModelTuple): boolean {
  return modelId === adaptiveFaceModel.modelId && modelRevision === adaptiveFaceModel.modelRevision
}

const EDGEFACE_DIMENSION = 512
const adaptiveSpec = z.object({
  sampling: z.literal('face-adaptive-v2'),
  releaseLock: z.literal('edgeface-release-v2'),
  adapter: z.literal('yunet-edgeface-s-gamma-v1'),
  dimension: z.literal(EDGEFACE_DIMENSION),
  maxFrames: z.literal(MAX_ADAPTIVE_FACE_FRAMES),
  maxFaces: z.literal(MAX_FACES),
  video: z.literal(true),
  peoplePolicy: z.literal('edgeface-s-heuristic-v1'),
  artifacts: z.tuple([
    z.object({ key: z.literal('yunet-2023mar'), sha256: z.literal('8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4') }),
    z.object({ key: z.literal('edgeface-s-gamma-checkpoint'), sha256: z.literal('dc59abda2e8580399fd115a1eeb07e1f21156196db604b884407bcf0f17efb07') }),
  ]),
})

const face = z.strictObject({
  ...common,
  task: z.literal('face.analysis'),
  contract: z.literal('face-tracks-v1'),
  rendition: z.literal('preview-1536'),
  sampling: z.enum(['single-v1', 'face-adaptive-v2']),
  maxFrames: z.int().min(1).max(MAX_ADAPTIVE_FACE_FRAMES),
  maxFaces: z.int().min(1).max(MAX_FACES),
  norm: z.literal('l2'),
  adapter: z.enum(['yunet-edgeface-s-gamma-v1', 'external']),
  video: z.boolean(),
  peoplePolicy: z.literal('edgeface-s-heuristic-v1').nullable(),
  releaseLock: z.literal('edgeface-release-v2').nullable(),
}).refine(row => {
  if (isAdaptiveFaceProfile(row)) return adaptiveSpec.safeParse(row).success
  return row.modelId !== adaptiveFaceModel.modelId && row.adapter === 'external' && row.releaseLock === null &&
    row.sampling === 'single-v1' && row.maxFrames === 1
})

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
