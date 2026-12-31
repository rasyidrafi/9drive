import { discardSavedUploads, getSavedUploadCount } from '@/lib/resumable-upload-cancellation'
import { cancelAllUploads, cancelUpload, queueUploads, retryFailedUpload, retryFailedUploads, type UploadFilesOptions } from '@/lib/resumable-upload-queue'
import { type PublishUpload, UploadState } from '@/lib/resumable-upload-state'

export type { UploadFilesOptions } from '@/lib/resumable-upload-queue'
export { initialUploadProgress, type UploadProgressFile, type UploadProgressState, type UploadProgressStatus } from '@/lib/resumable-upload-state'

export function createUploadActions(publish: PublishUpload, onCommitted: () => void) {
  const state = new UploadState(publish, onCommitted)

  return {
    uploadFiles: (options: UploadFilesOptions) => queueUploads(state, options),
    retryFailedUpload: (index: number) => retryFailedUpload(state, index),
    retryFailedUploads: () => retryFailedUploads(state),
    cancelUpload: (index: number) => cancelUpload(state, index),
    cancelAllUploads: () => cancelAllUploads(state),
    hasPendingUploads: () => (state.activeBatch()?.pendingCount ?? 0) > 0,
    findPendingMatch: (digest: string) => state.findPendingMatch(digest),
    dismissUploadProgress: () => state.dismiss(),
    getSavedUploadCount: () => getSavedUploadCount(state),
    discardSavedUploads: () => discardSavedUploads(state),
  }
}
