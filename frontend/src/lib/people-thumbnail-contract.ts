import { isPinnedBrowserArtifact, type BrowserArtifact } from './browser-artifact'

const FACE_PREFIX = import.meta.env.MODE === 'ai' ? '/system/ai/people/faces/' : ''
const FACE_SUFFIX = '/thumbnail'
const hex = /^[a-f0-9]{64}$/
const maxFaceBytes = 262_144

export type FaceIdentity = { id: string; ignored: boolean; frame?: number }
export type ReadyFaceGrant = FaceIdentity & { state: 'ready'; revision: string; bytes: number; digest: string } &
  ({ local: true } | { cached: true } | BrowserArtifact)
export type FaceGrant = ReadyFaceGrant | (FaceIdentity & { state: 'resolve' }) | (FaceIdentity & { state: 'denied' })

export function faceKey(face: FaceIdentity) { return JSON.stringify([face.id, face.ignored, face.frame ?? null]) }

function parseFrame(value: string | null): number | null | undefined {
  if (value === null) return undefined
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null
  const frame = Number(value)
  return Number.isSafeInteger(frame) ? frame : null
}

function validQueryKeys(params: URLSearchParams, internal: boolean) {
  for (const key of params.keys()) {
    if (!['frame', 'ignored', ...(internal ? ['revision', 'digest', 'bytes'] : [])].includes(key) || params.getAll(key).length !== 1) return false
  }
  return true
}

function validInternalReceipt(params: URLSearchParams, revision: string | null) {
  const digest = params.get('digest')
  const bytes = params.get('bytes')
  if (digest === null && bytes === null) return true
  if (revision === null || digest === null || bytes === null || !hex.test(digest) || !/^[1-9][0-9]*$/.test(bytes)) return false
  const size = Number(bytes)
  return Number.isSafeInteger(size) && size <= maxFaceBytes
}

function parseQuery(query: string | undefined, internal: boolean) {
  const params = new URLSearchParams(query)
  if (!validQueryKeys(params, internal)) return
  const ignored = params.get('ignored')
  if (ignored !== null && ignored !== '1') return
  const frame = parseFrame(params.get('frame'))
  if (frame === null) return
  const revision = params.get('revision')
  if (revision !== null && !hex.test(revision)) return
  if (!validInternalReceipt(params, revision)) return
  return { ignored: ignored === '1', ...(frame === undefined ? {} : { frame }), ...(revision === null ? {} : { revision }) }
}

function pathnameFaceId(pathname: string) {
  if (FACE_PREFIX === '' || !pathname.startsWith(FACE_PREFIX) || !pathname.endsWith(FACE_SUFFIX)) return
  const id = pathname.slice(FACE_PREFIX.length, -FACE_SUFFIX.length)
  return hex.test(id) ? id : undefined
}

export function parseFacePath(path: string, internal = false): (FaceIdentity & { revision?: string }) | undefined {
  if (path.includes('#')) return
  const [pathname, query, ...extra] = path.split('?')
  if (extra.length) return
  const id = pathnameFaceId(pathname)
  const parsed = parseQuery(query, internal)
  if (id === undefined || parsed === undefined) return
  return { id, ...parsed }
}

export function facePath(face: FaceIdentity, revision?: string) {
  const params = new URLSearchParams()
  if (face.frame !== undefined) params.set('frame', String(face.frame))
  if (face.ignored) params.set('ignored', '1')
  if (revision !== undefined) params.set('revision', revision)
  const query = params.toString()
  return `${FACE_PREFIX}${face.id}${FACE_SUFFIX}${query === '' ? '' : `?${query}`}`
}

function validFaceIdentity(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string' && hex.test(value.id) && typeof value.ignored === 'boolean' &&
    (value.frame === undefined || (typeof value.frame === 'number' && Number.isSafeInteger(value.frame) && value.frame >= 0))
}

function validReceipt(value: Record<string, unknown>): boolean {
  return typeof value.revision === 'string' && hex.test(value.revision) && typeof value.digest === 'string' && hex.test(value.digest) &&
    typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes > 0 && value.bytes <= maxFaceBytes
}

function validLocator(value: Record<string, unknown>) {
  if ('local' in value) return value.local === true && !('cached' in value) && !('url' in value) && !('ifMatch' in value)
  if ('cached' in value) return value.cached === true && !('url' in value) && !('ifMatch' in value)
  return isPinnedBrowserArtifact(value)
}

export function isFaceGrant(value: unknown): value is FaceGrant {
  if (value === null || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  if (!validFaceIdentity(item)) return false
  if (item.state === 'denied' || item.state === 'resolve') {
    return !['local', 'cached', 'url', 'ifMatch', 'revision', 'digest', 'bytes'].some(key => key in item)
  }
  return item.state === 'ready' && validReceipt(item) && validLocator(item)
}

export function faceReceiptKey(grant: ReadyFaceGrant) {
  return `${facePath(grant, grant.revision)}&digest=${grant.digest}&bytes=${grant.bytes}`
}
