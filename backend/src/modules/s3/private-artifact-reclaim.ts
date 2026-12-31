import { createHash } from 'node:crypto'
import type { S3StorageConfig } from '@prisma/client'
import { z } from 'zod'
import { privateArtifactReclaimEndpointsSetting } from '../../config/private-artifact-reclaim.js'

export const MAX_RECLAIM_HARD_PUT_DEADLINE_MS = 300_000
export const MAX_RECLAIM_CLOCK_SKEW_MS = 60_000
const MAX_RECLAIM_ENDPOINTS = 16

const reclaimEndpointSchema = z.strictObject({
  endpoint: z.string().url(),
  testedHardPutDeadlineMs: z.number().int().positive().max(MAX_RECLAIM_HARD_PUT_DEADLINE_MS),
  clockSkewMs: z.number().int().nonnegative().max(MAX_RECLAIM_CLOCK_SKEW_MS),
  tested: z.literal(true),
})

export type PrivateArtifactReclaimPolicy = { hardPutDeadlineMs: number; clockSkewMs: number }
type ReclaimEndpoint = PrivateArtifactReclaimPolicy & { endpoint: string }

function normalizeEndpoint(value: string): string | null {
  let url: URL
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' ||
      url.search !== '' || url.hash !== '') return null
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '/' ? '' : path}`
}

// WHY: An endpoint is only eligible when an operator explicitly affirms a tested hard
// WHY: total PUT deadline and reliable existence/conditional semantics; invalid config
// WHY: fails closed for the whole list rather than partially enabling another endpoint.
function configuredEndpoints(): ReclaimEndpoint[] {
  const raw = privateArtifactReclaimEndpointsSetting()?.trim()
  if (raw === undefined || raw === '') return []
  let value: unknown
  try { value = JSON.parse(raw) } catch { return [] }
  const parsed = z.array(reclaimEndpointSchema).max(MAX_RECLAIM_ENDPOINTS).safeParse(value)
  if (!parsed.success) return []
  const endpoints: ReclaimEndpoint[] = []
  const seen = new Set<string>()
  for (const item of parsed.data) {
    const endpoint = normalizeEndpoint(item.endpoint)
    if (endpoint === null || seen.has(endpoint)) return []
    seen.add(endpoint)
    endpoints.push({ endpoint, hardPutDeadlineMs: item.testedHardPutDeadlineMs, clockSkewMs: item.clockSkewMs })
  }
  return endpoints
}

export function hasConfiguredPrivateArtifactReclaimEndpoint(): boolean {
  return configuredEndpoints().length > 0
}

export function privateArtifactReclaimPolicy(
  config: Pick<S3StorageConfig, 'endpoint'>,
): PrivateArtifactReclaimPolicy | null {
  if (typeof config.endpoint !== 'string' || config.endpoint === '') return null
  const endpoint = normalizeEndpoint(config.endpoint)
  if (endpoint === null) return null
  const match = configuredEndpoints().find(value => value.endpoint === endpoint)
  return match ? { hardPutDeadlineMs: match.hardPutDeadlineMs, clockSkewMs: match.clockSkewMs } : null
}

function requiredText(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function validEndpointSetting(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === 'string'
}

export function artifactStorageFingerprint(
  config: Partial<Pick<S3StorageConfig, 'id' | 'bucket' | 'endpoint' | 'region' | 'forcePathStyle' | 'prefix'>>,
): string | null {
  if (!requiredText(config.id) || !requiredText(config.bucket) || !requiredText(config.region) ||
      !requiredText(config.prefix) || typeof config.forcePathStyle !== 'boolean' ||
      !validEndpointSetting(config.endpoint)) return null
  return createHash('sha256').update(JSON.stringify([
    config.id, config.bucket, config.endpoint ?? '', config.region, config.forcePathStyle, config.prefix,
  ])).digest('hex')
}
