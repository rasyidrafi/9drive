import { online } from '../workers/runtime.js'
import { createHash } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import { encryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { setWorkerStatus } from './admin-service.js'
import { cloudModels, cloudConfigSchema, type CloudConfig } from './cloud.js'
import { grantSchema, grantsSchema, taskSchema } from './tasks.js'
import { cloudSchedules, readCloudSchedule } from './cloud-scheduler.js'

export const builtinRouter = Router()
const toggle = z.strictObject({ task: taskSchema.optional(), enabled: z.boolean() })
const localOnly = { startsWith: 'local:' }
const invalid = () => new HttpError(400, 'INVALID_WORKER_SETTINGS', 'Check the worker settings and required provider fields.')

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
      const { cron, config } = readCloudSchedule(row.cloudConfig)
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
  if (!parsed.success || !cloudSchedules.safeParse(cron).success) throw invalid()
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
