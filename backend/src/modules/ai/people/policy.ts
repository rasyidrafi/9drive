import { AsyncLocalStorage } from 'node:async_hooks'
import { isUnitNorm } from '../face-pipeline.js'
import { getProfile } from '../profile-catalog.js'

export const MATCHER_VERSION = 'independent-core-v2'

type PeoplePolicy = Readonly<{
  review: number
  place: number
  create: number
  weakPlace: number
  merge: number
  pair: number
  margin: number
  minimumQuality: number
  coreQuality: number
  representatives: number
  recognitionQuality: (signals: Readonly<Record<string, number>>) => number
}>

// DESIGN: Conservative starting scores, not measured accuracy or probabilities.
const EDGEFACE: PeoplePolicy = Object.freeze({
  review: 0.62,
  place: 0.76,
  create: 0.82,
  weakPlace: 0.85,
  merge: 0.9,
  pair: 0.94,
  margin: 0.06,
  minimumQuality: 0.25,
  coreQuality: 0.65,
  representatives: 12,
  recognitionQuality(signals: Readonly<Record<string, number>>) {
    const values = Object.values(signals)
    if (values.length === 0 || !values.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return 0
    return Math.sqrt(Math.min(...values) * values.reduce((sum, value) => sum + value, 0) / values.length)
  },
})

const policies: ReadonlyMap<string, PeoplePolicy> = new Map([
  ['edgeface-s-heuristic-v1', EDGEFACE],
])

function validate(policy: PeoplePolicy): void {
  const scores = [
    0,
    policy.review,
    policy.place,
    policy.create,
    policy.weakPlace,
    policy.merge,
    policy.pair,
    1,
  ]
  if (
    !scores.slice(1).every((score, index) => score > (scores.at(index) ?? 1)) ||
    !(policy.margin > 0 && policy.margin < 1) ||
    !(
      0 <= policy.minimumQuality &&
      policy.minimumQuality < policy.coreQuality &&
      policy.coreQuality <= 1
    )
  ) {
    throw new Error('Invalid built-in People matching policy')
  }
}

for (const policy of policies.values()) validate(policy)

function approvedPeopleProfile(id: string) {
  const profile = getProfile(id)
  return profile?.task === 'face.analysis' && profile.peoplePolicy !== null && policies.has(profile.peoplePolicy)
    ? profile : undefined
}

export const peoplePolicyVersion = (id: string) => approvedPeopleProfile(id)?.peoplePolicy ?? undefined

const scope = new AsyncLocalStorage<{ profileId: string; policy: PeoplePolicy }>()

export function withPeoplePolicy<T>(profileId: string, callback: () => T): T {
  const current = scope.getStore()
  if (current?.profileId === profileId) return callback()
  if (current) throw new Error('People scope mismatch')
  const version = peoplePolicyVersion(profileId)
  const policy = version === undefined ? undefined : policies.get(version)
  if (!policy) throw new Error('People matching is not approved for this profile')
  return scope.run({ profileId, policy }, callback)
}

export function peoplePolicy(profileId?: string) {
  const current = scope.getStore()
  if (!current) throw new Error('People matching requires a profile scope')
  if (profileId !== undefined && current.profileId !== profileId) throw new Error('People scope mismatch')
  return current.policy
}

export function matchingVector(value: unknown, dimension: number): value is number[] {
  if (!Array.isArray(value) || value.length !== dimension) return false
  let squared = 0
  for (const component of value as unknown[]) {
    if (typeof component !== 'number' || !Number.isFinite(component)) return false
    squared += component * component
  }
  return isUnitNorm(Math.sqrt(squared))
}
