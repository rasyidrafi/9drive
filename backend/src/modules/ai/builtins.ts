import { online } from '../workers/runtime.js'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { Router } from 'express'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import { encryptText, decryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { setWorkerStatus } from './admin-service.js'
import { cloudModels, cloudConfigSchema, classifyCloud, type CloudConfig } from './cloud.js'
import { leasedFrames } from './input.routes.js'
import { claimJob, actOnLease } from './job-service.js'
import { grantSchema, grantsSchema, taskSchema, resultSchema } from './tasks.js'
import { loadTaxonomy } from './taxonomy/repository.js'
import { issueToken, tokenHash } from './worker-auth.js'

export const builtinRouter = Router()
const toggle = z.strictObject({ task: taskSchema.optional(), enabled: z.boolean() })
const schedules = z.enum(['0 * * * *', '0 */6 * * *', '0 2 * * *', '0 2 * * 0'])
const localOnly = { startsWith: 'local:' }
const invalid = () => new HttpError(400, 'INVALID_WORKER_SETTINGS', 'Check the worker settings and required provider fields.')
function unpack(value: string) {
  const { cron, config } = JSON.parse(decryptText(value))
  return { cron: schedules.parse(cron), config: cloudConfigSchema.parse(config) }
}

builtinRouter.get('/', async (req: AuthRequest, res) => {
  const rows = await prisma.registeredWorker.findMany({ where: { userId: req.user!.id, managedKey: { not: null }, compressionGrants: { equals: Prisma.DbNull } }, orderBy: { createdAt: 'asc' } })
  const local = rows.filter(w => w.managedKey?.startsWith('local:')).map(w => ({
    ...grantsSchema.parse(w.grants)[0], workerId: w.id, modelName: w.name,
    enabled: w.status === 'active', online: online(w, 120_000),
  }))
  const row = rows.find(w => w.managedKey === 'cloud' && w.status === 'active')
  let cloud = null
  if (row?.cloudConfig) {
    try {
      const { cron, config } = unpack(row.cloudConfig)
      const { provider, modelId, modelName, accountId, baseUrl } = config
      cloud = { provider, modelId, modelName, accountId, baseUrl, cron, lastRun: row.cloudLastRun, error: row.cloudError }
    } catch {
      cloud = { provider: 'unknown', modelId: 'Unavailable', cron: '', error: 'Reconfigure or disable this schedule.' }
    }
  }
  res.json({ local, cloudModels, cloud })
})

builtinRouter.patch('/', async (req: AuthRequest, res) => {
  const parsed = toggle.safeParse(req.body)
  if (!parsed.success) throw invalid()
  const { task, enabled } = parsed.data
  const userId = req.user!.id
  const rows = await prisma.registeredWorker.findMany({ where: { userId, managedKey: task ? `local:${task}` : localOnly, compressionGrants: { equals: Prisma.DbNull } }, select: { id: true } })
  if (!rows.length) throw invalid()
  for (const row of rows) await setWorkerStatus(userId, row.id, enabled ? 'active' : 'paused', true)
  res.sendStatus(204)
})

function cloudGrant(config: CloudConfig) {
  const identity = JSON.stringify([config.provider, config.modelId, config.baseUrl])
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 16)
  return grantSchema.parse({ task: 'image.classification', modelId: `cloud/${config.provider}/${config.modelId}`.replace(/[^a-zA-Z0-9._/-]/g, '_').slice(0, 96), modelRevision: `v1-${hash}` })
}

builtinRouter.put('/cloud', async (req: AuthRequest, res) => {
  const { cron, ...raw } = req.body ?? {}
  const parsed = cloudConfigSchema.safeParse(raw)
  if (!parsed.success || !schedules.safeParse(cron).success) throw invalid()
  const userId = req.user!.id
  const managedKey = 'cloud'
  const data = {
    name: 'Scheduled cloud classification', grants: [cloudGrant(parsed.data)], status: 'active',
    cloudConfig: encryptText(JSON.stringify({ config: parsed.data, cron })), cloudError: null,
    cloudLastRun: null, lastSeenAt: null, sessionHash: null, sessionExpiresAt: null,
  }
  await prisma.registeredWorker.upsert({ where: { userId_managedKey: { userId, managedKey } }, create: { userId, managedKey, ...data }, update: data })
  res.sendStatus(204)
})

builtinRouter.delete('/cloud', async (req: AuthRequest, res) => {
  await prisma.registeredWorker.updateMany({ where: { userId: req.user!.id, managedKey: 'cloud' }, data: {
    cloudConfig: null, cloudError: null, cloudLastRun: null, status: 'paused', sessionHash: null, sessionExpiresAt: null,
  } })
  res.sendStatus(204)
})

export function due(cron: string, now: Date) {
  if (now.getUTCMinutes() !== 0) return false
  const hour = now.getUTCHours()
  switch (cron) {
    case '0 * * * *': return true
    case '0 */6 * * *': return hour % 6 === 0
    case '0 2 * * *': return hour === 2
    case '0 2 * * 0': return hour === 2 && now.getUTCDay() === 0
    default: return false
  }
}

// One database reservation per scheduled slot, including across replicas. Never
// expose a bearer credential for the internal cloud worker to a browser or disk.
export async function runSchedules(now: Date) {
  if (now.getUTCMinutes() !== 0) return
  const slot = new Date(Math.floor(now.getTime() / 60000) * 60000)
  const rows = await prisma.registeredWorker.findMany({ where: { managedKey: 'cloud', status: 'active', cloudConfig: { not: null }, compressionGrants: { equals: Prisma.DbNull },
    updatedAt: { lt: slot }, user: { role: 'admin', status: 'active' }, OR: [{ cloudLastRun: null }, { cloudLastRun: { lt: slot } }] } })
  const runs = await Promise.allSettled(rows.map(async row => {
    const { cron, config } = unpack(row.cloudConfig!)
    if (!due(cron, now)) return
    const sessionHash = tokenHash(issueToken())
    const sessionExpiresAt = new Date(now.getTime() + 50 * 60000)
    const reserved = await prisma.registeredWorker.updateMany({ where: { id: row.id, status: 'active', updatedAt: row.updatedAt, cloudLastRun: row.cloudLastRun },
      data: { sessionHash, sessionExpiresAt, cloudLastRun: slot, lastSeenAt: now, cloudError: null } })
    if (!reserved.count) return
    const worker = { ...row, sessionHash, sessionExpiresAt }
    const signal = AbortSignal.timeout(48 * 60000)
    let error = null
    try {
      for (let i = 0; i < 100 && !signal.aborted; i++) {
        const job = await claimJob(worker, signal)
        if (!job) break
        try {
          const taxonomy = await loadTaxonomy(job.taxonomyVersion!)
          const frames = await leasedFrames(worker, job.id, tokenHash(job.leaseToken), signal)
          if (frames?.length !== 1) throw new Error('Preview unavailable')
          // The SDK supplies WebP, but Jev and some custom endpoints accept only JPEG/PNG.
          const image = sharp(frames[0]).flatten({ background: '#fff' })
          // Jev rejects either side below 280px, including wide screenshots.
          if (config.provider === 'typesafe') image.resize(384, 384, { fit: 'contain', background: '#fff' })
          const jpeg = await image.jpeg({ quality: 92 }).toBuffer()
          const result = resultSchema.parse(await classifyCloud(config, jpeg, taxonomy))
          await actOnLease(worker, job.id, job.leaseToken, { kind: 'complete', result })
        } catch {
          try {
            await actOnLease(worker, job.id, job.leaseToken, { kind: 'fail', code: 'TEMPORARY', retryable: true })
          } catch (error) {
            // Compression or replacement can fence a cloud lease while the
            // provider is working. It is not a provider/schedule failure.
            if (error instanceof HttpError && (error.status === 404 || error.status === 409)) continue
            throw error
          }
          throw new Error('Cloud job failed')
        }
      }
    } catch {
      error = 'Stopped after a failed job. Check provider settings, quota and image access.'
    } finally {
      await prisma.registeredWorker.updateMany({ where: { id: row.id, sessionHash }, data: { cloudError: error, sessionHash: null, sessionExpiresAt: null } })
    }
  }))
  if (runs.some(run => run.status === 'rejected')) throw new Error('Schedule check failed')
}

export function startCloudScheduler() {
  const tick = () => void runSchedules(new Date()).catch(() => console.warn('Cloud schedule check failed'))
  tick()
  setInterval(tick, 20000).unref()
}
