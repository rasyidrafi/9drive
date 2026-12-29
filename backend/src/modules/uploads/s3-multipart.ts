import type { UploadSession } from '@prisma/client'
import { finalize } from './s3-multipart-completion.js'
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
export { recordUsage as recordS3Usage, reserveSpace as reserveS3Space, s3SpaceHolds } from './s3-multipart-space.js'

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
      work: (lease) => {
        provider.started = true
        return finalize(locked, { ...lease, manifest })
      },
    })
  } finally {
    if (!provider.started) await release(locked).catch(() => undefined)
  }
}
