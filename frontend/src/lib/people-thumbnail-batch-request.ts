import { apiFetch } from './api'
import { aborted } from './thumbnail-cache-leases'
import { isTransientError } from './thumbnail-scheduler-policy'
import { faceKey, isFaceGrant, type FaceGrant, type FaceIdentity } from './people-thumbnail-contract'

const attempts = 3
const retryMs = 300

function delay(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(aborted()); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    function cancel() { clearTimeout(timer); reject(aborted()) }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function responseGrants(reply: unknown, faces: FaceIdentity[]): FaceGrant[] {
  if (reply === null || typeof reply !== 'object' || !('items' in reply) || !Array.isArray(reply.items)) throw new Error('Invalid People thumbnail authorization')
  const grants: unknown[] = reply.items
  if (grants.length !== faces.length) throw new Error('Invalid People thumbnail authorization')
  if (!grants.every((grant, index) => {
    const face = faces.at(index)
    return face !== undefined && isFaceGrant(grant) && faceKey(grant) === faceKey(face)
  })) throw new Error('Invalid People thumbnail grant')
  return grants as FaceGrant[]
}

export type FaceRequest = FaceIdentity & { known?: string }

export async function authorizePeopleBatch(createItems: () => FaceRequest[], signal: AbortSignal) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const faces = createItems()
      const items = faces.map(face => ({ id: face.id, ignored: face.ignored, ...(face.frame === undefined ? {} : { frame: face.frame }), ...(face.known === undefined ? {} : { known: face.known }) }))
      const reply = await apiFetch<unknown>('/system/ai/people/faces/thumbnails', {
        method: 'POST', body: JSON.stringify({ items }), cache: 'no-store', signal,
      })
      return responseGrants(reply, faces)
    } catch (error) {
      if (signal.aborted || !isTransientError(error) || attempt === attempts - 1) throw error
      await delay(signal, retryMs * (attempt + 1))
    }
  }
  throw new Error('People thumbnail authorization failed')
}
