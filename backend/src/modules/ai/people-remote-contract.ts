import { z } from 'zod'
import { getProfile, profileDigest } from './profile-catalog.js'
import { MATCHER_VERSION, matchingVector, peoplePolicyVersion } from './people/policy.js'

const MAX_GROUPING_ID_LENGTH = 96
const MAX_EVIDENCE_KEY_LENGTH = 191

const id = z.string().min(1).max(MAX_GROUPING_ID_LENGTH)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const person = z.strictObject({ id, hidden: z.boolean(), provisional: z.boolean().optional(), separated: z.array(id).optional() })
const face = z.strictObject({
  id, fileId: id, resultId: id, slot: z.int().nonnegative(), space: hash,
  personId: id.nullable(), confirmed: z.boolean(), core: z.boolean().optional(), skipped: z.boolean(),
  rejected: z.array(id), quality: z.number().min(0).max(1).optional(),
  evidenceKey: z.string().max(MAX_EVIDENCE_KEY_LENGTH).optional(), frames: z.array(z.int().nonnegative()).optional(),
})

export const groupingScope = z.strictObject({
  profileId: hash, contractDigest: hash, policyVersion: id, matcherVersion: id, snapshot: z.uuid(),
})
export type GroupingScope = z.infer<typeof groupingScope>

export const groupingPairing = z.strictObject({ personId: id, sourceId: id })
export type GroupingPairing = z.infer<typeof groupingPairing>
export const groupingReply = z.strictObject({ scope: groupingScope, pairing: groupingPairing.nullable() })

const groupingRequest = z.strictObject({
  scope: groupingScope,
  book: z.strictObject({ people: z.record(id, person), faces: z.record(id, face) }),
  input: z.strictObject({
    target: id, mergePeers: z.array(id).optional(), active: z.array(id),
    vectors: z.array(z.tuple([id, z.array(z.number())])), complete: z.boolean(),
  }),
})
export type GroupingRequest = z.infer<typeof groupingRequest>

export function groupingContract(profileId: string) {
  const profile = getProfile(profileId)
  const policyVersion = peoplePolicyVersion(profileId)
  if (!profile || policyVersion === undefined) throw new Error('Unapproved People grouping profile.')
  return { profileId, contractDigest: profileDigest(profile), policyVersion, matcherVersion: MATCHER_VERSION }
}

export function sameGroupingScope(left: GroupingScope, right: GroupingScope) {
  return left.profileId === right.profileId && left.contractDigest === right.contractDigest &&
    left.policyVersion === right.policyVersion && left.matcherVersion === right.matcherVersion &&
    left.snapshot === right.snapshot
}

function scopedIds(ids: readonly string[], rows: Record<string, unknown>) {
  return new Set(ids).size === ids.length && ids.every(key => Object.hasOwn(rows, key))
}

function validBook({ people, faces }: GroupingRequest['book'], profileId: string) {
  return Object.entries(people).every(([key, row]) => key === row.id && scopedIds(row.separated ?? [], people)) &&
    Object.entries(faces).every(([key, row]) => key === row.id && row.space === profileId &&
      (row.personId === null || Object.hasOwn(people, row.personId)) && scopedIds(row.rejected, people))
}

function validEvidence({ scope, book, input }: GroupingRequest, dimension: number) {
  return validBook(book, scope.profileId) && Object.hasOwn(book.people, input.target) &&
    scopedIds(input.mergePeers ?? [], book.people) && scopedIds(input.active, book.faces) &&
    scopedIds(input.vectors.map(([key]) => key), book.faces) &&
    input.vectors.every(([, vector]) => matchingVector(vector, dimension))
}

export function parseGroupingRequest(value: unknown): GroupingRequest {
  const parsed = groupingRequest.safeParse(value)
  if (!parsed.success) throw new Error('Invalid People grouping request.')
  const { scope } = parsed.data
  const expected = { ...groupingContract(scope.profileId), snapshot: scope.snapshot }
  const dimension = getProfile(scope.profileId)?.dimension
  if (dimension === undefined || !sameGroupingScope(expected, scope) || !validEvidence(parsed.data, dimension)) {
    throw new Error('Invalid People grouping evidence.')
  }
  return parsed.data
}
