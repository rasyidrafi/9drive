import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { isUnitNorm } from './face-pipeline.js'
import { parseFrameSamplesForProfile, type FrameManifestProfile } from './frame-samples.js'
import { MAX_INPUT_FRAMES } from './input-rendition.js'
import type { ProfileSpec } from './profile-catalog.js'
import { MAX_ADAPTIVE_FACE_FRAMES, MAX_EMBEDDING_COMPONENTS, MAX_FACES, modelPart } from './profile-spec.js'
import { hierarchicalClassificationSchema } from './taxonomy/validate-result.js'

const MAX_LABEL_LENGTH = 80
const MAX_OBJECTS = 64
const MAX_OCR_TEXT_LENGTH = 8192
const MAX_OCR_LINES = 256
const MAX_CAPTION_LENGTH = 1024
export const MAX_WORKER_GRANTS = 32

const label = z.string().normalize('NFC').trim().min(1).max(MAX_LABEL_LENGTH)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'Expected a printable label')

const vector = z.array(z.number()).min(1).max(MAX_EMBEDDING_COMPONENTS)
const unit = z.number().min(0).max(1)
const box = z.tuple([unit, unit, unit, unit]).refine(([left, top, right, bottom]) => left < right && top < bottom)
function detection(maxFrames: number) {
  return z.strictObject({ box, score: unit, frameIndex: z.int().min(0).lt(maxFrames) })
}
const faceDetection = detection(MAX_ADAPTIVE_FACE_FRAMES)
const boundedDetection = detection(MAX_INPUT_FRAMES)
const text = z.string().refine(value => !/\p{Cs}/u.test(value))

type Detection = z.infer<typeof faceDetection>
type Representative = Detection & { observations?: Detection[] }

function hasValidObservations(row: Representative) {
  const { observations } = row
  if (!observations) return true
  return new Set(observations.map(({ frameIndex }) => frameIndex)).size === observations.length &&
    observations.some(({ frameIndex, box, score }) => frameIndex === row.frameIndex && score === row.score &&
      box.every((coordinate, index) => coordinate === row.box.at(index)))
}

const faceObservations = z.array(faceDetection).min(2).max(MAX_ADAPTIVE_FACE_FRAMES).optional()
const boundedObservations = z.array(boundedDetection).min(2).max(MAX_INPUT_FRAMES).optional()
const faceQuality = z.strictObject({ size: unit, sharpness: unit, exposure: unit, pose: unit, visibility: unit })

export const resultPayloads = {
  'image.classification': hierarchicalClassificationSchema,
  'image.embedding': z.strictObject({ vector }),
  'face.analysis': z.strictObject({
    faces: z.array(faceDetection.extend({
      vector,
      quality: faceQuality,
      observations: faceObservations,
    }).refine(hasValidObservations)).max(MAX_FACES),
  }),
  'image.object_detection': z.strictObject({
    objects: z.array(boundedDetection.extend({
      label,
      observations: boundedObservations,
    }).refine(row => hasValidObservations(row) && (row.observations?.every(({ score }) => score <= row.score) ?? true))).max(MAX_OBJECTS),
  }),
  'image.ocr': z.strictObject({
    text: text.max(MAX_OCR_TEXT_LENGTH),
    lines: z.array(boundedDetection.extend({
      text: text.min(1).max(MAX_OCR_TEXT_LENGTH).refine(value => value === value.trim() && !/[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/u.test(value)),
    })).min(1).max(MAX_OCR_LINES).optional(),
  }).refine(({ text, lines }) => !lines || text === lines.map(line => line.text).join('\n')),
  'image.caption': z.strictObject({ caption: text.max(MAX_CAPTION_LENGTH).refine(value => value.trim().length > 0) }),
}

export type Task = keyof typeof resultPayloads
export const tasks = Object.keys(resultPayloads) as [Task, ...Task[]]
export const taskSchema = z.enum(tasks)

// DESIGN: Claims bind concrete grants for these tasks; vector tasks stay profile-bound.
export const modelAgnosticTasks = ['image.ocr', 'image.caption', 'image.classification', 'image.object_detection'] as const satisfies readonly Task[]
const modelAgnosticSet: ReadonlySet<string> = new Set(modelAgnosticTasks)
export function isModelAgnostic(task: string): boolean {
  return modelAgnosticSet.has(task)
}
export const grantSchema = z.strictObject({ task: taskSchema, modelId: modelPart, modelRevision: modelPart })
export type Grant = z.infer<typeof grantSchema>
export const grantsSchema = z.array(grantSchema).min(1).max(MAX_WORKER_GRANTS)
  .refine(rows => new Set(rows.map(row => JSON.stringify(row))).size === rows.length)

type Profile = { task: string; modelId: string; modelRevision: string }

export function queueProfile<T extends string>({ task, modelId, modelRevision }: Profile & { task: T }) {
  return isModelAgnostic(task) ? { task, modelId: '', modelRevision: '' } : { task, modelId, modelRevision }
}

export function matchesGrant(grant: Grant, job: Profile) {
  return grant.task === job.task && grant.modelId === job.modelId && grant.modelRevision === job.modelRevision
}

export function permits(worker: { grants: unknown }, job: Profile) {
  const grants = grantsSchema.safeParse(worker.grants)
  return grants.success && grants.data.some(grant => matchesGrant(grant, job))
}

type ExecutableProfile = Profile & { executionModelId?: string | null; executionModelRevision?: string | null }

export function permitsExecution(worker: { grants: unknown }, job: ExecutableProfile) {
  const { executionModelId: modelId, executionModelRevision: modelRevision } = job
  if (modelId == null || modelId === '' || modelRevision == null || modelRevision === '' || !isModelAgnostic(job.task) &&
      (modelId !== job.modelId || modelRevision !== job.modelRevision)) return false
  return permits(worker, { task: job.task, modelId, modelRevision })
}

export const resultSchema = z.union(Object.entries(resultPayloads).map(([key, schema]) => {
  const task = taskSchema.parse(key)
  return schema.transform(value => ({ task, json: JSON.stringify(value) }))
}))
export type Completion = z.infer<typeof resultSchema>

function matchesVector(profile: ProfileSpec, components: number[]) {
  if (components.length !== profile.dimension) return false
  const length = Math.hypot(...components)
  return profile.norm === 'l2' ? isUnitNorm(length) : Number.isFinite(length) && length > 0
}

function matchesProfile(profile: ProfileSpec, payload: unknown) {
  if (profile.task === 'image.embedding') {
    const parsed = resultPayloads['image.embedding'].safeParse(payload)
    return parsed.success && matchesVector(profile, parsed.data.vector)
  }
  const parsed = resultPayloads['face.analysis'].safeParse(payload)
  if (!parsed.success || parsed.data.faces.length > profile.maxFaces) return false
  function allowedFrame({ frameIndex }: Detection) {
    return frameIndex < profile.maxFrames
  }
  return parsed.data.faces.every(face => matchesVector(profile, face.vector) && allowedFrame(face) &&
    (face.observations?.every(allowedFrame) ?? true))
}

function decodeCompletion({ json }: Completion): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

// WHY: A result, including one with no faces, cannot identify the trusted spec for the lease.
export function validateProfileResult(profile: ProfileSpec, result: Completion): void {
  if (profile.task !== result.task || !matchesProfile(profile, decodeCompletion(result))) {
    throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Result does not match the leased AI profile.')
  }
}

const frameReference = z.object({ frameIndex: z.int().min(0) })
const trackedFrameReference = frameReference.extend({ observations: z.array(frameReference).optional() })
const frameReferences = z.object({
  faces: z.array(trackedFrameReference).optional(),
  objects: z.array(trackedFrameReference).optional(),
  lines: z.array(trackedFrameReference).optional(),
})

// WHY: A result can reference only frames retrieved by this exact lease.
export function validFrameReferences(
  result: Completion,
  { frameDigests, profile }: { frameDigests: unknown; profile?: FrameManifestProfile },
): boolean {
  if (!['face.analysis', 'image.object_detection', 'image.ocr'].includes(result.task)) return true
  const payload = decodeCompletion(result)
  const parsedResult = resultPayloads[result.task].safeParse(payload)
  if (!parsedResult.success) return false
  const parsed = frameReferences.safeParse(payload)
  if (!parsed.success) return false
  const { faces, objects, lines } = parsed.data
  const detections = faces ?? objects ?? lines ?? []
  const samples = parseFrameSamplesForProfile(frameDigests, profile)
  if (samples.length === 0) return false
  function wasDelivered({ frameIndex }: { frameIndex: number }) {
    return samples.at(frameIndex) !== undefined
  }
  return detections.every(row => wasDelivered(row) && (row.observations?.every(wasDelivered) ?? true))
}
