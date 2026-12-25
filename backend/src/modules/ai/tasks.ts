import { z } from 'zod'
import { MAX_INPUT_FRAMES } from './input-rendition.js'
import { hierarchicalClassificationSchema } from './taxonomy/validate-result.js'

// This is model output, not trusted UI text. Reject hidden controls, empty
// labels and case/normalization duplicates; preserve the model's display case.
const label = z.string().normalize('NFC').trim().min(1).max(80)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'Expected a printable label')

// Classification is always the hierarchical taxonomy shape; semantic checks
// run per leased version in job-service (see taxonomy/validate-result.ts).
const classification = hierarchicalClassificationSchema

const component = z.number()
const unit = z.number().min(0).max(1)
const box = z.tuple([unit, unit, unit, unit]).refine(([left, top, right, bottom]) => left < right && top < bottom)
const detection = z.strictObject({ box, score: unit, frameIndex: z.int().min(0).lt(MAX_INPUT_FRAMES) })
const text = z.string().refine(value => !/\p{Cs}/u.test(value))

// Each strict result has a distinct top-level key. Parse before acquiring locks,
// then verify the inferred task against the actual lease in the transaction.
const results = {
  'image.classification': classification,
  'image.embedding': z.strictObject({ vector: z.array(component).min(1).max(2048) }),
  'face.analysis': z.strictObject({
    faces: z.array(detection.extend({ vector: z.array(component).min(1).max(512) })).max(16),
  }),
  'image.object_detection': z.strictObject({ objects: z.array(detection.extend({ label })).max(64) }),
  'image.ocr': z.strictObject({
    text: text.max(8192),
    lines: z.array(detection.extend({
      text: text.min(1).max(8192).refine(value => value === value.trim() && !/[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/u.test(value)),
    })).min(1).max(256).optional(),
  }).refine(({ text, lines }) => !lines || text === lines.map(line => line.text).join('\n')),
  'image.caption': z.strictObject({ caption: text.max(1024).refine(value => value.trim().length > 0) }),
}

export type Task = keyof typeof results
export const tasks = Object.keys(results) as [Task, ...Task[]]
export const taskSchema = z.enum(tasks)

// Any-model tasks: claims bind the concrete grant at claim time. Exact
// tasks (image.embedding, face.analysis) stay profile-bound.
export const modelAgnosticTasks = ['image.ocr', 'image.caption', 'image.classification', 'image.object_detection'] as const satisfies readonly Task[]
const modelAgnosticSet: ReadonlySet<string> = new Set(modelAgnosticTasks)
export function isModelAgnostic(task: string): boolean {
  return modelAgnosticSet.has(task)
}
const modelPart = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}(?![\s\S])/)
export const grantSchema = z.strictObject({ task: taskSchema, modelId: modelPart, modelRevision: modelPart })
export type Grant = z.infer<typeof grantSchema>
export const grantsSchema = z.array(grantSchema).min(1).max(32)
  .refine(rows => new Set(rows.map(row => JSON.stringify(row))).size === rows.length)

type Profile = { task: string; modelId: string; modelRevision: string }

// Queue identity is independent of which worker wins a lease.
export function queueProfile<T extends string>({ task, modelId, modelRevision }: Profile & { task: T }) {
  return isModelAgnostic(task) ? { task, modelId: '', modelRevision: '' } : { task, modelId, modelRevision }
}

export function matchesGrant(grant: Grant, job: Profile) {
  return grant.task === job.task && grant.modelId === job.modelId && grant.modelRevision === job.modelRevision
}

export function permits(worker: { grants: unknown }, job: Profile) {
  return grantsSchema.parse(worker.grants).some(grant => matchesGrant(grant, job))
}

type ExecutableProfile = Profile & { executionModelId?: string | null; executionModelRevision?: string | null }

export function permitsExecution(worker: { grants: unknown }, job: ExecutableProfile) {
  const { executionModelId: modelId, executionModelRevision: modelRevision } = job
  if (!modelId || !modelRevision || !isModelAgnostic(job.task) &&
      (modelId !== job.modelId || modelRevision !== job.modelRevision)) return false
  return permits(worker, { task: job.task, modelId, modelRevision })
}

// Encode only the validated payload. JSON.stringify also canonicalizes -0.
export const resultSchema = z.union(tasks.map(task => results[task].transform(value => ({
  task, json: JSON.stringify(value),
}))))
export type Completion = z.infer<typeof resultSchema>

// Only called on schema-validated completions. A valid index must refer to a
// frame that this exact lease retrieved, not merely fit the transport limit.
export function validFrameReferences(result: Completion, frameDigests: unknown): boolean {
  if (!['face.analysis', 'image.object_detection', 'image.ocr'].includes(result.task)) return true
  const { faces, objects, lines } = JSON.parse(result.json)
  const detections: { frameIndex: number }[] = faces ?? objects ?? lines ?? []
  return detections.every(({ frameIndex }) => Array.isArray(frameDigests) && typeof frameDigests[frameIndex] === 'string')
}
