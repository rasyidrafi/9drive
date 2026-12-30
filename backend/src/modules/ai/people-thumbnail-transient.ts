import { digest } from './people-repository.js'
import type { ThumbnailSource } from './people-thumbnail-access.js'
import type { WebpReceipt } from './still-preview-remote.js'

const maxReceipts = 256
const receipts = new Map<string, WebpReceipt>()

type TransientIdentity = { userId: string; faceId: string; source: ThumbnailSource; cropKey: string }

function key({ userId, faceId, source, cropKey }: TransientIdentity) {
  return digest([userId, faceId, source, cropKey])
}

export function transientReceipt(identity: TransientIdentity) {
  return receipts.get(key(identity))
}

export function forgetTransientReceipt(identity: TransientIdentity) {
  receipts.delete(key(identity))
}

export function rememberTransientReceipt(identity: TransientIdentity, receipt: WebpReceipt) {
  const id = key(identity)
  receipts.delete(id)
  receipts.set(id, receipt)
  if (receipts.size > maxReceipts) {
    const oldest = receipts.keys().next().value
    if (oldest !== undefined) receipts.delete(oldest)
  }
}

// WHY: Access still checks the live file version. The exact observation, pixels and scope
// WHY: survive verified compression; a different observation or consent epoch cannot hit.
export function frameCropIdentity(source: ThumbnailSource) {
  return digest([source.profileId, source.fileId, source.resultId, source.version, source.scopeEpoch,
    source.requestedFrameIndex, source.digest, source.box, source.ignored])
}
