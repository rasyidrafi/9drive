import { directProfiles } from '../modules/recovery/direct-profiles.js'

export function recoveryDeliveryEnabled(): boolean {
  return process.env.MEDIA_RECOVERY_ENABLED === 'true'
}

export function recoveryRestrictionsEnabled(): boolean {
  return recoveryDeliveryEnabled() || process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS === 'true'
}

export function workerRecoveryPolicy() {
  return { profiles: new Set<string>(directProfiles), partialGif: true }
}
