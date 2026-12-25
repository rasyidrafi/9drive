// Called by the operator's hourly UTC timer; jobs still require a saved schedule.
import { prisma } from '../../config/prisma.js'
import { runSchedules } from './cloud-scheduler.js'

if (require.main === module && process.env.AI_CLOUD_CLOCK === 'external') {
  runSchedules(new Date()).catch(() => {
    console.error('Could not check scheduled cloud jobs')
    process.exitCode = 1
  }).finally(() => prisma.$disconnect())
}
