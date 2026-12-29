import { isAbsolute } from 'node:path'

export function recoveryDirectory(): string | undefined {
  const root = process.env.MEDIA_RECOVERY_DIRECTORY?.trim()
  return root !== undefined && isAbsolute(root) ? root : undefined
}

export function recoveryRestrictionsEnabled(): boolean {
  return recoveryDirectory() !== undefined || process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS === 'true'
}

export function workerRecoveryPolicy(env: NodeJS.ProcessEnv) {
  const known = new Set(['gif', 'jpeg', 'png', 'webp', 'bmff'])
  const requested = (env.MEDIA_RECOVERY_PROFILES ?? '').split(',').map(value => value.trim()).filter(value => value !== '')
  if (requested.some(profile => !known.has(profile))) throw new Error('Invalid MEDIA_RECOVERY_PROFILES')
  return { profiles: new Set(requested), partialGif: env.MEDIA_RECOVERY_PARTIAL_GIF === 'true' }
}

export function recoveryOriginalRetentionEnabled(): boolean {
  return process.env.MEDIA_RECOVERY_ENABLED === 'true' || recoveryRestrictionsEnabled()
}
