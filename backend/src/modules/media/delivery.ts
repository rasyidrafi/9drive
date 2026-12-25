import { profileVersion } from './profile.js'
import type { File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { enqueue, sourceVersion, taskFor } from './queue.js'
import { readOutput } from './storage.js'

// Only call this with an owner-authorized, active file. Never render on the API thread.
export async function getThumbnail(file: File): Promise<Buffer | null> {
  const task = taskFor(file.mimeType)
  if (!task) throw new HttpError(415, 'MEDIA_UNSUPPORTED', 'Unsupported thumbnail format.')
  const key = { fileId: file.id, task, sourceVersion: sourceVersion(file), profileVersion }
  const job = await prisma.mediaJob.findUnique({
    where: { fileId_task_sourceVersion_profileVersion: key, userId: file.userId },
    select: { status: true, outputKey: true, priority: true, updatedAt: true },
  })
  if (job?.status === 'completed' && job.outputKey) {
    const data = await readOutput(job.outputKey)
    if (data) return data
  }
  if (job?.status === 'failed') throw new HttpError(422, 'MEDIA_FAILED', 'Thumbnail generation failed.')
  if (job?.status === 'queued' && job.priority >= 100) {
    const policy = await prisma.mediaPolicy.findUnique({ where: { userId: file.userId } })
    if (policy && !(task === 'image.thumbnail' ? policy.imageEnabled : policy.videoEnabled)) {
      throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
    }
  } else if (job?.status !== 'leased') {
    const queued = await enqueue(file, 100, job?.status === 'completed' ? job : undefined)
    if (!queued) throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
  }
  return null
}
