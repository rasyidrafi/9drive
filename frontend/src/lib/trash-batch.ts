type Failure = { fileId: string }
type RestoreResult = { restoredIds: string[]; failed: Failure[] }
type DeleteResult = { deleted: number; failed: Failure[] }
type Result = RestoreResult | DeleteResult

const batchLimit = 100

export async function runTrashBatch(fileIds: string[], submit: (chunk: string[]) => Promise<Result>) {
  const ids = [...new Set(fileIds)]
  const removedIds: string[] = []
  let succeeded = 0
  let failed = 0
  let unconfirmed = 0

  for (let offset = 0; offset < ids.length; offset += batchLimit) {
    const chunk = ids.slice(offset, offset + batchLimit)
    try {
      const result = await submit(chunk)
      const rejected = new Set(result.failed.map(({ fileId }) => fileId))
      const candidates = chunk.filter((id) => !rejected.has(id))
      failed += chunk.length - candidates.length

      if ('restoredIds' in result) {
        const reported = new Set(result.restoredIds)
        const restored = candidates.filter((id) => reported.has(id))
        removedIds.push(...restored)
        succeeded += restored.length
        unconfirmed += candidates.length - restored.length
      } else {
        // Permanent delete returns a count, not IDs. If a file was already gone,
        // the API silently skips it and we cannot infer which remaining rows changed.
        const deleted = Math.min(candidates.length, result.deleted)
        succeeded += deleted
        unconfirmed += candidates.length - deleted
        if (deleted === candidates.length) removedIds.push(...candidates)
      }
    } catch (error) {
      if (error instanceof Error && 'failedIds' in error && Array.isArray(error.failedIds)) {
        const rejected = new Set(error.failedIds)
        const confirmed = chunk.filter(id => rejected.has(id)).length
        if (confirmed) {
          failed += confirmed
          unconfirmed += chunk.length - confirmed
          continue
        }
      }
      // A lost response is not proof that the provider did nothing. Stop further
      // requests and let the caller refresh the authoritative Trash listing.
      unconfirmed += ids.length - offset
      break
    }
  }

  return { removedIds, succeeded, failed, unconfirmed }
}
