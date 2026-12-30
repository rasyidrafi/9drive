const HEX_RADIX = 16
const INVALID_ARTIFACT = 'Storage did not return the verified media.'

export type BrowserArtifact = { url: string; ifMatch?: string; digest: string; bytes: number }

function isStorageUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://')
}

export function isBrowserArtifact(value: unknown): value is BrowserArtifact {
  if (value === null || typeof value !== 'object') return false
  const { url, bytes, digest, ifMatch } = value as Partial<BrowserArtifact>
  return isStorageUrl(url) && typeof bytes === 'number' &&
    Number.isSafeInteger(bytes) && bytes > 0 && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) &&
    (ifMatch === undefined || typeof ifMatch === 'string')
}

export async function sha256(bytes: BufferSource) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(HEX_RADIX).padStart(2, '0')).join('')
}

function signedTarget(url: string) {
  const target = new URL(url)
  const params = target.searchParams
  if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
    (params.get('X-Amz-Signature') ?? '') === '') throw new Error(INVALID_ARTIFACT)
  return target
}

function signedRequest({ url, ifMatch }: BrowserArtifact) {
  const target = signedTarget(url)
  const params = target.searchParams
  const headers = new Headers()
  if (ifMatch !== undefined) {
    if (!/^"[^"\x00-\x1f\x7f]+"$/.test(ifMatch) ||
        !params.get('X-Amz-SignedHeaders')?.split(';').includes('if-match')) throw new Error(INVALID_ARTIFACT)
    headers.set('If-Match', ifMatch)
  } else if ((params.get('versionId') ?? '') === '' || params.get('versionId') === 'null') throw new Error(INVALID_ARTIFACT)
  return { target, headers }
}

export function isPinnedBrowserArtifact(value: unknown): value is BrowserArtifact {
  if (!isBrowserArtifact(value)) return false
  try {
    signedRequest(value)
    return true
  } catch { return false }
}

async function boundedBody(response: Response, bytes: number) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error(INVALID_ARTIFACT)
  const buffer = new Uint8Array(bytes)
  let offset = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (offset + chunk.value.length > bytes) throw new Error(INVALID_ARTIFACT)
      buffer.set(chunk.value, offset)
      offset += chunk.value.length
    }
    if (offset !== bytes) throw new Error(INVALID_ARTIFACT)
    return buffer
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

// WHY: A presigned read has no application credentials and never follows a provider redirect.
// WHY: Validate the exact receipt before a decoder, player or persistent cache sees bytes.
export async function readBrowserArtifact(artifact: BrowserArtifact, { signal, limit }: { signal: AbortSignal; limit: number }) {
  if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || artifact.bytes > limit) throw new Error(INVALID_ARTIFACT)
  const { target, headers } = signedRequest(artifact)
  const response = await fetch(target, { signal, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
  return await readVerifiedBody(artifact, { response, signal, limit })
}

export async function readVerifiedBody(artifact: Pick<BrowserArtifact, 'bytes' | 'digest'>, {
  response, signal, limit,
}: { response: Response; signal: AbortSignal; limit: number }) {
  if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || artifact.bytes > limit) throw new Error(INVALID_ARTIFACT)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw Object.assign(new Error(INVALID_ARTIFACT), { status: response.status, retryAfter: response.headers.get('Retry-After') })
  }
  const data = await boundedBody(response, artifact.bytes)
  if (await sha256(data) !== artifact.digest) throw new Error(INVALID_ARTIFACT)
  signal.throwIfAborted()
  return data
}
