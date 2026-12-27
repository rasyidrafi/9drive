import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { jobDelays, jobNotFound, type JobRow, jobSelect, newestJobFirst, ownedJobs, publicJob, publishedResults } from './admin-jobs.js'
import { ownedWorker } from './admin-workers.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { isModelAgnostic, resultPayloads } from './tasks.js'

export { backfillJobs, enqueueJobs } from './admin-enqueue.js'
export { cancelJob, deleteJobResult, reprocessJob, retryJob } from './admin-job-actions.js'
export { listFileTasks } from './admin-results.js'
export { createWorker, listWorkers, setWorkerStatus } from './admin-workers.js'

// WHY: Never load OCR, biometric data or vectors into an admin response query.
// WHY: Retrieve only classification outputs in one bounded lookup per snapshot.
async function publicJobs(tx: Prisma.TransactionClient, { userId, jobs }: { userId: string; jobs: JobRow[] }) {
  const published = await publishedResults(tx, { userId, jobs })
  const ids = jobs
    .flatMap(job => job.task === 'image.classification' ? published.get(job.id)?.id ?? [] : [])
  const labels = ids.length
    ? await tx.aiResult.findMany({
        where: {
          userId,
          id: { in: ids },
          task: 'image.classification',
        },
        select: { id: true, result: true },
      })
    : []
  const results = new Map(labels.map(({ id, result }) => [id, resultPayloads['image.classification'].safeParse(result).data]))
  const delays = await jobDelays(tx, { userId, jobs })
  return jobs.map(job => {
    const result = published.get(job.id)
    return {
      ...publicJob(job, { delay: delays.get(job.id), result }),
      result: (result && results.get(result.id)) ?? null,
    }
  })
}

export function listJobs(userId: string, workerId?: string) {
  return prisma.$transaction(
    async (tx) => {
      const where: Prisma.AiJobWhereInput = ownedJobs(userId)
      if (workerId !== undefined) {
        const worker = await ownedWorker(tx, { userId, id: workerId })
        // DESIGN: The profile columns and deduplication key use a case-sensitive collation.
        where.OR = enrollmentGrantsSchema
          .parse(worker.grants)
          .map((grant) => (isModelAgnostic(grant.task) ? { task: grant.task } : grant))
      }
      const counts = { queued: 0, leased: 0, completed: 0, failed: 0, cancelled: 0, deleted: 0 }
      const byStatus = await tx.aiJob.groupBy({ by: ['status'], where, _count: { _all: true } })
      for (const { status, _count } of byStatus) {
        if (Object.hasOwn(counts, status)) counts[status as keyof typeof counts] = _count._all
      }
      const jobs = await tx.aiJob.findMany({
        where,
        select: jobSelect,
        orderBy: newestJobFirst,
        take: 50,
      })
      return { counts, jobs: await publicJobs(tx, { userId, jobs }) }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}

export async function getJob(userId: string, id: string) {
  return await prisma.$transaction(
    async (tx) => {
      const job = await tx.aiJob.findFirst({
        where: { ...ownedJobs(userId), id },
        select: jobSelect,
      })
      if (!job) throw jobNotFound()
      const [visible] = await publicJobs(tx, { userId, jobs: [job] })
      return visible
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}
