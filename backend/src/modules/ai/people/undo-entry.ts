import { z } from 'zod'

const undoPersonId = z.uuid()
const undoFaceId = z.string().regex(/^[0-9a-f]{64}$/)
// WHY: Zod records discard __proto__ before key validation, but malformed undo should conflict.
const undoDictionary = z
  .unknown()
  .refine(
    (value) => typeof value === 'object' && value !== null && !Object.hasOwn(value, '__proto__'),
  )
const undoPerson = z.strictObject({
  id: undoPersonId,
  name: z.string().nullable(),
  hidden: z.boolean(),
  coverId: z.string().nullable(),
})
const undoFace = z.strictObject({
  id: undoFaceId,
  fileId: z.string(),
  jobId: z.string(),
  slot: z.number(),
  space: z.string(),
  pending: z.boolean().optional(),
  personId: z.string().nullable(),
  confirmed: z.boolean(),
  rejected: z.array(z.string()),
  suggestion: z.string().nullable(),
  skipped: z.boolean(),
})
const undoEntry = z.strictObject({
  people: undoDictionary.pipe(z.record(undoPersonId, undoPerson.nullable())),
  faces: undoDictionary.pipe(z.record(undoFaceId, undoFace)),
})

export function parseUndoEntry(entry: unknown) {
  if (
    typeof entry !== 'object' ||
    entry === null ||
    !Object.hasOwn(entry, 'people') ||
    !Object.hasOwn(entry, 'faces')
  )
    return null
  const parsed = undoEntry.safeParse(entry)
  return parsed.success ? parsed.data : null
}
