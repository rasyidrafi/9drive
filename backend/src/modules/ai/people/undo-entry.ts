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
  identityId: undoPersonId.nullable().optional(),
  provisional: z.boolean().optional(),
  separated: z.array(undoPersonId).optional(),
})
const undoFace = z.strictObject({
  id: undoFaceId,
  fileId: z.string(),
  resultId: z.string(),
  slot: z.number(),
  space: z.string(),
  personId: z.string().nullable(),
  confirmed: z.boolean(),
  rejected: z.array(z.string()),
  suggestion: z.string().nullable(),
  skipped: z.boolean(),
  ignored: z.boolean().optional(),
  sampleIndex: z.number().int().nonnegative().optional(),
  core: z.boolean().optional(),
  quality: z.number().optional(),
  evidenceKey: z.string().optional(),
  frames: z.array(z.number()).optional(),
  alternative: z.string().nullable().optional(),
})
const undoEntry = z.strictObject({
  people: undoDictionary.pipe(z.record(undoPersonId, undoPerson.nullable())),
  faces: undoDictionary.pipe(z.record(undoFaceId, undoFace)),
}).refine(({ people, faces }) =>
  Object.entries(people).every(([id, row]) => row === null || row.id === id) &&
  Object.entries(faces).every(([id, row]) => row.id === id),
)

const operation = z.strictObject({
  before: undoEntry,
  after: undoEntry,
  merge: z.strictObject({
    sourceId: undoPersonId,
    personId: undoPersonId,
    targetMembers: z.array(undoFaceId),
    dormantRejections: z.array(undoFaceId).optional(),
  }).optional(),
  profileId: z.string().optional(),
  profileIds: z.array(z.string()).optional(),
  activeFaceIds: z.array(undoFaceId).optional(),
  identities: z.array(z.strictObject({ before: identityRow().nullable(), after: identityRow().nullable() })).optional(),
})

function identityRow() {
  return z.strictObject({ id: undoPersonId, name: z.string().nullable(), hidden: z.boolean(), coverId: undoFaceId.nullable() })
}

export function parseOperation(entry: unknown) {
  const parsed = operation.safeParse(entry)
  return parsed.success ? parsed.data : null
}
