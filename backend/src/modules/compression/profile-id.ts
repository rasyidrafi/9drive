export const PROFILE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/

export const defaultProfileId = 'default'
export const defaultProfile = {
  id: defaultProfileId,
  title: 'Default',
  description: 'Use the video settings configured on the worker.',
}

export function isProfileId(value: unknown): value is string {
  return typeof value === 'string' && PROFILE_ID_PATTERN.test(value)
}
