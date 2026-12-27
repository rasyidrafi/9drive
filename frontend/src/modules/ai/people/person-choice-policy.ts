import type { Person } from './api'

export function canLinkToIdentity(target: Person, sourceProfileId: string): boolean {
  return target.kind === 'identity' && !target.hidden && !target.profileIds.includes(sourceProfileId)
}

export type ChoiceScope = { profileId?: string; linkFromProfileId?: string; mergeFromIdentityId?: string | null }

export function isEligibleChoice(person: Person, { profileId, linkFromProfileId, mergeFromIdentityId }: ChoiceScope) {
  if (linkFromProfileId !== undefined) return canLinkToIdentity(person, linkFromProfileId)
  if (profileId === undefined || person.kind !== 'cluster' || person.profileIds[0] !== profileId) return false
  return mergeFromIdentityId == null || person.identityId === null || person.identityId === mergeFromIdentityId
}
