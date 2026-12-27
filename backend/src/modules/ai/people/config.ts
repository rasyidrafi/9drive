import { historicalProfile } from '../profiles.js'
import type { Space, VectorConfig } from '../vector/types.js'
import { peoplePolicyVersion } from './policy.js'

export type PeopleConfig = VectorConfig

export function peopleConfig(vector?: VectorConfig, env = process.env): PeopleConfig | undefined {
  if (!vector || env.AI_PEOPLE_ENABLED !== 'true') return
  return {
    ...vector,
    get spaces() {
      return vector.spaces.filter((space) => space.task === 'face.analysis' &&
        historicalProfile(space.profileId)?.peoplePolicy != null)
    },
  }
}

export function matchingSpace(config: PeopleConfig, profileId: string): Space | undefined {
  if (peoplePolicyVersion(profileId) === undefined) return undefined
  return config.spaces.find((space) => space.profileId === profileId && space.task === 'face.analysis')
}
