import { aiConfig } from './config.js'
import { prisma } from '../../config/prisma.js'
import { runSchedules } from './cloud-scheduler.js'

// DESIGN: Called by the operator's hourly UTC timer; jobs still require a saved schedule.
if (import.meta.main && aiConfig.externalClock) {
  runSchedules(new Date()).catch(() => {
    console.error('Could not check scheduled cloud jobs')
    process.exitCode = 1
  }).finally(() => prisma.$disconnect())
}
