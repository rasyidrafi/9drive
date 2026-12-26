type Failure = { fileId: string }
type RestoreResult = { restoredIds: string[]; failed: Failure[] }
type DeleteResult = { deleted: number; failed: Failure[] }
type Result = RestoreResult | DeleteResult
type BatchSummary = { removedIds: string[]; succeeded: number; failed: number; unconfirmed: number }

const batchLimit = 100

function mergeResult(
  summary: BatchSummary,
  { chunk, result }: { chunk: string[]; result: Result },
) {
  const rejected = new Set(result.failed.map(({ fileId }) => fileId))
  const candidates = chunk.filter((id) => !rejected.has(id))
  summary.failed += chunk.length - candidates.length

  if ('restoredIds' in result) {
    const reported = new Set(result.restoredIds)
    const restored = candidates.filter((id) => reported.has(id))
    summary.removedIds.push(...restored)
    summary.succeeded += restored.length
    summary.unconfirmed += candidates.length - restored.length
    return
  }

  const deleted = Math.min(candidates.length, result.deleted)
  summary.succeeded += deleted
  summary.unconfirmed += candidates.length - deleted
  // WHY: Delete returns a count, not IDs. A skipped file makes each remaining row uncertain.
  if (deleted === candidates.length) summary.removedIds.push(...candidates)
}

function countConfirmedFailures(chunk: string[], error: unknown) {
  if (!(error instanceof Error) || !('failedIds' in error) || !Array.isArray(error.failedIds))
    return 0
  const rejected = new Set<unknown>(error.failedIds)
  return chunk.filter((id) => rejected.has(id)).length
}

export async function runTrashBatch(fileIds: string[], submit: (chunk: string[]) => Promise<Result>) {
  const ids = [...new Set(fileIds)]
  const summary: BatchSummary = { removedIds: [], succeeded: 0, failed: 0, unconfirmed: 0 }

  // WHY: A lost response must stop subsequent destructive requests until the caller refreshes.
  async function submitFrom(offset: number): Promise<void> {
    if (offset >= ids.length) return
    const chunk = ids.slice(offset, offset + batchLimit)
    try {
      mergeResult(summary, { chunk, result: await submit(chunk) })
    } catch (error) {
      const confirmed = countConfirmedFailures(chunk, error)
      if (confirmed === 0) {
        summary.unconfirmed += ids.length - offset
        return
      }
      summary.failed += confirmed
      summary.unconfirmed += chunk.length - confirmed
    }
    await submitFrom(offset + batchLimit)
  }
  await submitFrom(0)
  return summary
}
