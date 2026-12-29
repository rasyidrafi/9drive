import { z } from 'zod'
import { defaultProfile, defaultProfileId, PROFILE_ID_PATTERN } from './profile-id.js'

export { defaultProfile, defaultProfileId } from './profile-id.js'

const maxProfiles = 12
const maxTitle = 64
const maxDescription = 240
export const profileIdSchema = z.string().regex(PROFILE_ID_PATTERN)
export const profileSchema = z.strictObject({
  id: profileIdSchema,
  title: z.string().trim().min(1).max(maxTitle),
  description: z.string().trim().min(1).max(maxDescription),
})
export type CompressionProfile = z.infer<typeof profileSchema>
export const profileList = z.array(profileSchema).min(1).max(maxProfiles).refine(rows =>
  rows[0].id === defaultProfileId && new Set(rows.map(row => row.id)).size === rows.length)

export function advertisedProfiles(report: unknown) {
  if (report == null || typeof report !== 'object' || !('profiles' in report)) return [defaultProfile]
  return profileList.safeParse(report.profiles).data ?? []
}
