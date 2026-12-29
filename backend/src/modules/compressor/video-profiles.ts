import { defaultProfile, defaultProfileId, isProfileId } from '../compression/profile-id.js'
import { videoSettings } from './normalize-video.js'

const maxProfiles = 12
const maxTitle = 64
const maxDescription = 240
const configuredKeys = new Set(['id', 'title', 'description', 'encoder', 'preset', 'crf'])

type ConfiguredProfile = { id: string; title: string; description: string; encoder?: string; preset?: string; crf?: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedProfileText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized.length > 0 && normalized.length <= maxLength ? normalized : undefined
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isOptionalInteger(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value))
}

function readConfiguredProfile(value: Record<string, unknown>): ConfiguredProfile | undefined {
  const { id, title, description, encoder, preset, crf } = value
  const normalizedTitle = normalizedProfileText(title, maxTitle)
  const normalizedDescription = normalizedProfileText(description, maxDescription)
  if (!isProfileId(id)) return undefined
  if (normalizedTitle === undefined || normalizedDescription === undefined) return undefined
  if (!isOptionalString(encoder) || !isOptionalString(preset) || !isOptionalInteger(crf)) return undefined
  return {
    id,
    title: normalizedTitle,
    description: normalizedDescription,
    ...(encoder === undefined ? {} : { encoder }),
    ...(preset === undefined ? {} : { preset }),
    ...(crf === undefined ? {} : { crf }),
  }
}

function parseConfiguredProfile(value: unknown): ConfiguredProfile {
  if (!isRecord(value) || Object.keys(value).some(key => !configuredKeys.has(key))) {
    throw new Error('Invalid video profile.')
  }
  const profile = readConfiguredProfile(value)
  if (profile === undefined) throw new Error('Invalid video profile.')
  return profile
}

function parseConfiguredProfiles(value: unknown): ConfiguredProfile[] {
  if (!Array.isArray(value)) throw new Error('Invalid video profiles.')
  const rows = value.map(parseConfiguredProfile)
  const ids = rows.map(row => row.id)
  if (ids.length < 1 || ids.length > maxProfiles || ids[0] !== defaultProfileId || new Set(ids).size !== ids.length) {
    throw new Error('Invalid video profiles.')
  }
  return rows
}

export function videoProfiles(env: NodeJS.ProcessEnv) {
  const rows = env.VIDEO_PROFILES === undefined ? [parseConfiguredProfile(defaultProfile)]
    : parseConfiguredProfiles(JSON.parse(env.VIDEO_PROFILES))
  const profiles = rows.map(({ id, title, description }) => ({ id, title, description }))
  const settings = rows.map(({ id, encoder, preset, crf }) => {
    if (id === defaultProfileId) {
      if (encoder !== undefined || preset !== undefined || crf !== undefined) throw new Error('Default profile uses VIDEO_* settings.')
      return videoSettings(env)
    }
    if (encoder === undefined) throw new Error('Missing video profile encoder.')
    return videoSettings({ VIDEO_ENCODER: encoder, VIDEO_PRESET: preset, VIDEO_CRF: crf?.toString(), VIDEO_THREADS: env.VIDEO_THREADS })
  })
  return { profiles, settings }
}
