import { prisma } from '../config/prisma.js'
import { candidates, retryBeforeUpgrade } from '../modules/compression/recovery-retry.js'

// WHY: Use the same pre-upgrade cutoff on restart, never a moving time window.
async function main() {
  const cutoff = new Date(process.argv[2])
  if (!(cutoff.getTime() < Date.now()) || cutoff.toISOString() !== process.argv[2]) throw new Error('Expected a past UTC release cutoff')
  const jobs = await prisma.compressionJob.findMany({ where: candidates(cutoff), select: { id: true } })
  let queued = 0
  let unavailable = 0
  for (const job of jobs) {
    try {
      if (await retryBeforeUpgrade(job.id, cutoff)) queued++
    } catch {
      unavailable++
    }
  }
  process.stdout.write(`${JSON.stringify({ candidates: jobs.length, queued, unavailable })}\n`)
}

await main().finally(() => prisma.$disconnect())
