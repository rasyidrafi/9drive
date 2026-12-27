import { createContext, use } from 'react'
import type { PeopleProfile } from './api'

const PROFILE_ID_PREVIEW_LENGTH = 8

export const ProfileLabels = createContext<readonly PeopleProfile[]>([])
export const AccessWithdrawal = createContext<(() => void) | null>(null)

export const usePeopleWithdrawal = () => use(AccessWithdrawal)

export function profileLabel(profile: PeopleProfile) {
  return `${profile.label} · ${profile.modelRevision}`
}

export function useProfileLabels() {
  const profiles = use(ProfileLabels)
  return (profileId: string) => {
    const profile = profiles.find(item => item.id === profileId)
    return profile ? profileLabel(profile) : `Model ${profileId.slice(0, PROFILE_ID_PREVIEW_LENGTH)}`
  }
}
