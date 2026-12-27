import { HTTP } from '../../utils/http-status.js'
import { online } from '../workers/runtime.js'
import { createHash } from 'node:crypto'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { encryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { setWorkerStatus } from './admin-service.js'
import { cloudModels, cloudConfigSchema, type CloudConfig } from './cloud.js'
import { grantSchema } from './tasks.js'
import { cloudSchedules, readCloudSchedule } from './cloud-scheduler.js'
import { managedLocalGrant } from './routing.js'

export const builtinRouter = Router()
const WORKER_ONLINE_MS = 120_000
const GRANT_HASH_PREFIX_CHARS = 16
const MAX_GRANT_MODEL_ID_CHARS = 96
const toggle = z.strictObject({ workerId: z.uuid().optional(), enabled: z.boolean() })
const localOnly = { startsWith: 'local:' }
function setPrivateCache(res: Response) {
  res.set('Cache-Control', 'private, no-store')
}

const invalid = () =>
  new HttpError(
    HTTP.BAD_REQUEST,
    'INVALID_WORKER_SETTINGS',
    'Check the worker settings and required provider fields.',
  )

builtinRouter.get('/', async (req: AuthRequest, res) => {
  setPrivateCache(res)
  const rows = await prisma.registeredWorker.findMany({
    where: {
      userId: authenticatedUser(req).id,
      managedKey: { not: null },
      processingGrants: { equals: Prisma.DbNull },
      compressionGrants: { equals: Prisma.DbNull },
    },
    orderBy: { createdAt: 'asc' },
  })
  const local = rows.flatMap((worker) => {
    const grant = managedLocalGrant(worker)
    return grant === undefined ? [] : [{
      ...grant,
      workerId: worker.id,
      modelName: worker.name,
      enabled: worker.status === 'active',
      online: online(worker, WORKER_ONLINE_MS),
    }]
  })
  const row = rows.find((worker) => worker.managedKey === 'cloud' && worker.status === 'active')
  let cloud = null
  if (row != null && row.cloudConfig != null && row.cloudConfig !== '') {
    try {
      const { cron, config } = readCloudSchedule(row.cloudConfig)
      const { provider, modelId, modelName, accountId, baseUrl } = config
      cloud = {
        provider,
        modelId,
        modelName,
        accountId,
        baseUrl,
        cron,
        lastRun: row.cloudLastRun,
        error: row.cloudError,
      }
    } catch {
      cloud = {
        provider: 'unknown',
        modelId: 'Unavailable',
        cron: '',
        error: 'Reconfigure or disable this schedule.',
      }
    }
  }
  res.json({ local, cloudModels, cloud })
})

builtinRouter.patch('/', async (req: AuthRequest, res) => {
  setPrivateCache(res)
  const parsed = toggle.safeParse(req.body)
  if (!parsed.success) throw invalid()
  const { workerId, enabled } = parsed.data
  const userId = authenticatedUser(req).id
  const rows = await prisma.registeredWorker.findMany({
    where: {
      userId,
      id: workerId,
      managedKey: localOnly,
      processingGrants: { equals: Prisma.DbNull },
      compressionGrants: { equals: Prisma.DbNull },
    },
    select: { id: true, managedKey: true, grants: true },
  })
  const local = rows.filter((row) => managedLocalGrant(row) !== undefined)
  if (!local.length) throw invalid()
  for (const row of local)
    await setWorkerStatus({
      userId,
      id: row.id,
      status: enabled ? 'active' : 'paused',
      managed: true,
    })
  res.sendStatus(HTTP.NO_CONTENT)
})

function cloudGrant(config: CloudConfig) {
  const identity = JSON.stringify([config.provider, config.modelId, config.baseUrl])
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, GRANT_HASH_PREFIX_CHARS)
  return grantSchema.parse({
    task: 'image.classification',
    modelId: `cloud/${config.provider}/${config.modelId}`
      .replace(/[^a-zA-Z0-9._/-]/g, '_')
      .slice(0, MAX_GRANT_MODEL_ID_CHARS),
    modelRevision: `v1-${hash}`,
  })
}

builtinRouter.put('/cloud', async (req: AuthRequest, res) => {
  setPrivateCache(res)
  const body: unknown = req.body
  if (typeof body !== 'object' || body === null) throw invalid()
  const { cron, ...raw } = body as Record<string, unknown>
  const parsed = cloudConfigSchema.safeParse(raw)
  const schedule = cloudSchedules.safeParse(cron)
  if (!parsed.success || !schedule.success) throw invalid()
  const userId = authenticatedUser(req).id
  const managedKey = 'cloud'
  const data = {
    name: 'Scheduled cloud classification',
    grants: [cloudGrant(parsed.data)],
    status: 'active',
    cloudConfig: encryptText(JSON.stringify({ config: parsed.data, cron: schedule.data })),
    cloudError: null,
    cloudLastRun: null,
    lastSeenAt: null,
    sessionHash: null,
    sessionExpiresAt: null,
  }
  await prisma.registeredWorker.upsert({
    where: { userId_managedKey: { userId, managedKey } },
    create: { userId, managedKey, ...data },
    update: data,
  })
  res.sendStatus(HTTP.NO_CONTENT)
})

builtinRouter.delete('/cloud', async (req: AuthRequest, res) => {
  setPrivateCache(res)
  await prisma.registeredWorker.updateMany({
    where: { userId: authenticatedUser(req).id, managedKey: 'cloud' },
    data: {
      cloudConfig: null,
      cloudError: null,
      cloudLastRun: null,
      status: 'paused',
      sessionHash: null,
      sessionExpiresAt: null,
    },
  })
  res.sendStatus(HTTP.NO_CONTENT)
})
