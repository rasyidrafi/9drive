import { z } from 'zod'

const maxProfiles = 12
const maxTitle = 64
const maxDescription = 240
export const defaultProfileId = 'default'
export const profileIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
export const profileSchema = z.strictObject({
  id: profileIdSchema,
  title: z.string().trim().min(1).max(maxTitle),
  description: z.string().trim().min(1).max(maxDescription),
})
export type CompressionProfile = z.infer<typeof profileSchema>
export const profileList = z.array(profileSchema).min(1).max(maxProfiles).refine(rows =>
  rows[0].id === defaultProfileId && new Set(rows.map(row => row.id)).size === rows.length)
export const defaultProfile = { id: defaultProfileId, title: 'Default', description: 'Use the video settings configured on the worker.' }

export function advertisedProfiles(report: unknown) {
  if (report == null || typeof report !== 'object' || !('profiles' in report)) return [defaultProfile]
  return profileList.safeParse(report.profiles).data ?? []
}
