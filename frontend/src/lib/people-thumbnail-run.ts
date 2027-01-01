import { aborted } from './thumbnail-cache-leases'
import { onSessionChange } from './auth'
import type { pendingThumbnail } from './thumbnail-pending'
import { authorizePeopleBatch } from './people-thumbnail-batch-request'
import { peopleThumbnailSequence, takePeopleThumbnailGrant } from './people-thumbnail-listing'
import { thumbnailBinding } from './thumbnail-database'
import { canReuseSession } from './thumbnail-policy'
import type { FaceGrant, FaceIdentity, ReadyFaceGrant } from './people-thumbnail-contract'

const timeoutMs = 10_000
export type Tile = { face: FaceIdentity; binding: string; pending: ReturnType<typeof pendingThumbnail> }
export type KnownFace = { revision: string; key: string; binding: string }
export type Group = { face: FaceIdentity; tiles: Tile[]; sequence: number; token: number; accepting: boolean; known?: KnownFace; onJoin?: (tile: Tile) => boolean }
type Listed = { group: Group; grant?: ReadyFaceGrant; token: number }
type Deliver = (group: Group, value: { grant: FaceGrant; binding: string; token: number }) => void

function batchSignal(groups: Group[], binding: string) {
  const controller = new AbortController()
  const checkBinding = () => { if (thumbnailBinding() !== binding) controller.abort() }
  const stopSession = onSessionChange(checkBinding)
  if (typeof window !== 'undefined') window.addEventListener('storage', checkBinding)
  const onAbort = () => { if (groups.every(group => !group.accepting || group.tiles.every(tile => tile.pending.signal.aborted))) controller.abort() }
  function add(group: Group, tile: Tile) {
    if (controller.signal.aborted || !group.accepting) return false
    group.tiles.push(tile)
    tile.pending.signal.addEventListener('abort', onAbort)
    return true
  }
  for (const group of groups) {
    for (const tile of group.tiles) tile.pending.signal.addEventListener('abort', onAbort)
    group.onJoin = tile => add(group, tile)
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, stop() {
    clearTimeout(timer)
    stopSession()
    if (typeof window !== 'undefined') window.removeEventListener('storage', checkBinding)
    for (const group of groups) {
      group.accepting = false
      group.onJoin = undefined
      for (const tile of group.tiles) tile.pending.signal.removeEventListener('abort', onAbort)
    }
  } }
}

function isAborted(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/* WHY: A superseded group or a changed session is retryable; an explicit
 * authorization refusal/failure must fall back instead of looping. */
function fail(tiles: Tile[], error: unknown) {
  for (const tile of tiles) {
    if (isAborted(error)) tile.pending.invalidate(error)
    else tile.pending.fail(error)
  }
}

function refuse(tiles: Tile[]) {
  for (const tile of tiles) tile.pending.fail(aborted())
}

function safeDeliver(item: Listed, { grant, binding, deliver }: { grant: FaceGrant; binding: string; deliver: Deliver }) {
  item.group.accepting = false
  try { deliver(item.group, { grant, binding, token: item.token }) }
  catch (error) { fail(item.group.tiles, error) }
}

async function deliverRemaining(items: Listed[], { binding, signal, deliver, known }: { binding: string; signal: AbortSignal; deliver: Deliver; known: (face: FaceIdentity, binding: string) => KnownFace | undefined }) {
  if (!items.length) return
  try {
    const requests = () => items.map(item => {
      item.group.known = known(item.group.face, binding)
      return { ...item.group.face, ...(item.group.known ? { known: item.group.known.revision } : {}) }
    })
    const grants = await authorizePeopleBatch(requests, signal)
    for (const [index, item] of items.entries()) {
      const grant = grants.at(index)
      if (grant === undefined) throw new Error('Missing People thumbnail grant')
      safeDeliver(item, { grant, binding, deliver })
    }
  } catch (error) {
    for (const item of items) { item.group.accepting = false; fail(item.group.tiles, error) }
  }
}

export async function runPeopleBatch(groups: Group[], { tiles, deliver, known }: { tiles: Tile[]; deliver: Deliver; known: (face: FaceIdentity, binding: string) => KnownFace | undefined }) {
  const binding = tiles.at(0)?.binding
  if (binding === undefined) { refuse(tiles); return }
  const batch = batchSignal(groups, binding)
  try {
    if (thumbnailBinding() !== binding) throw aborted()
    const fresh = canReuseSession()
    const listed = groups.map(group => {
      const grant = takePeopleThumbnailGrant(group.face)
      return { group, grant: fresh ? grant : undefined, token: peopleThumbnailSequence(group.face) }
    })
    for (const item of listed) if (item.grant !== undefined) safeDeliver(item, { grant: item.grant, binding, deliver })
    await deliverRemaining(listed.filter(item => item.grant === undefined), { binding, signal: batch.signal, deliver, known })
  } catch (error) {
    for (const group of groups) { group.accepting = false; fail(group.tiles, error) }
  }
  finally { batch.stop() }
}
