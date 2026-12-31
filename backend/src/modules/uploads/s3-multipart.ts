import type { UploadSession } from '@prisma/client'
import { finalize, reconcileFinalPart } from './s3-multipart-completion.js'
import { withS3Upload } from './s3-multipart-provider.js'
import {
  claim,
  expiredError,
  hasFinalPart,
  hasUploadId,
  isFreshBusy,
  manifestOf,
  progress,
  release,
  reload,
  type S3Progress,
} from './s3-multipart-state.js'

export { abortS3Multipart } from './s3-multipart-completion.js'
export {
  initS3Multipart,
  s3MultipartPartSize,
} from './s3-multipart-init.js'

export async function getS3MultipartProgress(session: UploadSession): Promise<S3Progress> {
  if (session.status === 'completed') return progress(session)
  const manifest = manifestOf(session)
  if (!hasUploadId(session.s3UploadId)) {
    if (!isFreshBusy(session)) throw expiredError()
    return progress(session)
  }
  if (!hasFinalPart(session, manifest)) return progress(session)
  const locked = await claim(session)
  if (!locked) return progress(await reload(session))
  // WHY: Retain the lease for uncertain provider outcomes, not pre-dispatch failures.
  const provider = { started: false }
  try {
    return await withS3Upload(locked, {
      work: async (lease) => {
        const durable = manifestOf(locked)
        const reconciled = await reconcileFinalPart(locked, { ...lease, manifest: durable })
        provider.started = true
        return await finalize(locked, { ...lease, manifest: reconciled })
      },
    })
  } finally {
    if (!provider.started) await release(locked).catch(() => undefined)
  }
}
