import { Prisma } from '@prisma/client'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../../config/prisma.js'
import { requireAdmin, requireAuth, type AuthRequest } from '../../../middleware/auth.middleware.js'
import { HttpError } from '../../../utils/http-error.js'
import { actionSchema, ActionError, applyAction } from './actions.js'
import type { PeopleConfig } from './config.js'
import { access, conflict, inventory, locked, missing, restore, save, writer } from './repository.js'
import { work } from './sync.js'
import { faceThumbnail } from './thumbnail.js'
import type { Face } from './types.js'
import { views } from './views.js'

const revision = z.int().nonnegative()
const version = z.strictObject({ revision })
const policy = version.extend({ enabled: z.boolean() })
const edit = version.extend({ action: actionSchema })
const page = { offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(40) }
const peopleQuery = z.strictObject({ ...page, hidden: z.enum(['0','1']).default('0') })
const facesQuery = z.strictObject({ ...page, view: z.enum(['person','review','unassigned']), personId: z.uuid().optional() })
function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid People request.')
  return parsed.data
}

export function peopleRouter(config: PeopleConfig) {
  const router = Router()
  router.use(requireAuth, requireAdmin)
  router.get('/availability', (_req, res) => { res.json({ available: true }) })
  router.get('/status', async (req: AuthRequest, res) => {
    const userId = req.user!.id
    const healthy = await config.store.healthy().catch(() => false)
    res.json(await prisma.$transaction(async tx => {
      const { enabled, indexing, state, revision } = await access(tx, userId)
      const basic = { enabled, indexing, revision, healthy, calibrated: config.rules.size === config.spaces.length,
        lastSyncAt: state?.lastSyncAt ?? null, failed: state?.failed ? 1 : 0 }
      if (!enabled || !indexing || !state) return { ...basic, pending: 0, processed: 0, review: 0, canUndo: false }
      const data = await inventory(tx, userId, config)
      return { ...basic, pending: work(config, data, state).pending, processed: data.active.size,
        review: views(data).review, canUndo: !!state.undo }
    }))
  })
  for (const kind of ['policy','reset','retry'] as const) {
    const register = kind === 'policy' ? router.put.bind(router) : router.post.bind(router)
    register(`/${kind}`, async (req: AuthRequest, res) => {
      const userId = req.user!.id
      const input = kind === 'policy' ? parse(policy, req.body) : parse(version, req.body)
      await prisma.$transaction(async tx => {
        const owner = await writer(tx, userId, input.revision)
        const enabled = kind === 'policy' ? parse(policy, req.body).enabled : kind === 'retry'
        if (enabled && (!owner.indexing || (kind === 'retry' && !owner.enabled))) throw locked()
        if (kind === 'reset') {
          await tx.aiPeopleSource.deleteMany({ where: { userId } })
          await tx.aiPerson.deleteMany({ where: { userId } })
        }
        await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, enabled,
          workKey: null, cursor: null, failed: false, ...(kind === 'reset' ? { undo: Prisma.DbNull, lastSyncAt: null } : {}) } })
      })
      res.json({ revision: input.revision + 1 })
    })
  }
  router.post('/actions', async (req: AuthRequest, res) => {
    const userId = req.user!.id
    const { revision, action } = parse(edit, req.body)
    await prisma.$transaction(async tx => {
      const owner = await writer(tx, userId, revision)
      if (!owner.enabled || !owner.indexing) throw locked()
      const { book, active } = await inventory(tx, userId, config)
      const undoing = action.type === 'undo'
      let next
      try { next = undoing ? restore(book, active, owner.state?.undo) : applyAction(book, action, active) }
      catch (error) {
        if (error instanceof ActionError) throw conflict()
        throw error
      }
      const delta = await save(tx, userId, book, next)
      await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 },
        undo: undoing ? Prisma.DbNull : delta,
        ...(['rename', 'hide', 'cover', 'skip'].includes(action.type) ? {} : { workKey: null, cursor: null }) } })
    })
    res.json({ revision: revision + 1 })
  })
  async function read(userId: string) {
    return prisma.$transaction(async tx => {
      const owner = await access(tx, userId)
      if (!owner.enabled || !owner.indexing) throw locked()
      return { revision: owner.revision, ...views(await inventory(tx, userId, config)) }
    })
  }
  // Keep name searches out of proxy access logs and browser URL history.
  async function listPeople(req: AuthRequest, res: Response) {
    const { offset, limit, hidden } = parse(peopleQuery, req.query)
    const q = req.method === 'POST' ? parse(z.strictObject({ q: z.string().max(191) }), req.body).q : ''
    const { people, revision } = await read(req.user!.id)
    const matches = people.filter(p => p.hidden === (hidden === '1') && (p.name ?? '').toLowerCase().includes(q.trim().toLowerCase()))
    res.json({ revision, total: matches.length, items: matches.slice(offset, offset + limit) })
  }
  router.get('/people', listPeople)
  router.post('/people/search', listPeople)
  router.get('/faces', async (req: AuthRequest, res) => {
    const { view, personId, offset, limit } = parse(facesQuery, req.query)
    const { list, revision } = await read(req.user!.id)
    res.json({ revision, ...list(view, personId, offset, limit) })
  })
  router.get('/faces/:id/thumbnail', async (req: AuthRequest, res) => {
    const userId = req.user!.id
    const id = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.id)
    async function authorize() {
      return prisma.$transaction(async tx => {
        const owner = await access(tx, userId)
        if (!owner.enabled || !owner.indexing) throw missing()
        // The UUID prefix is just a lookup hint, never an access grant. Avoid
        // scanning an owner's entire book twice per visible thumbnail.
        const jobId = [id.slice(0,8), id.slice(8,12), id.slice(12,16), id.slice(16,20), id.slice(20,32)].join('-')
        const job = await tx.aiJob.findFirst({ where: { id: jobId, userId, task: 'face.analysis', status: 'completed',
          file: { userId, status: 'active', deletedAt: null } },
          select: { result: true, updatedAt: true, fileId: true, modelId: true, modelRevision: true, peopleSource: true,
            frameDigests: true, videoFaceConsent: true, file: { select: { mimeType: true } } } })
        if (!job || !mediaAllowsTask(job.file.mimeType, 'face.analysis') || (isVideo(job.file.mimeType) && !job.videoFaceConsent)) throw missing()
        const source = job.peopleSource
        if (!source || source.userId !== userId || source.version.getTime() !== job.updatedAt.getTime()
          || !config.spaces.some(s => s.collection === source.space && s.modelId === job.modelId && s.modelRevision === job.modelRevision)) throw missing()
        const face = (source.faces as Face[]).find(f => f.id === id && f.fileId === job.fileId && f.jobId === jobId)
        if (!face) throw missing()
        const result = job.result as {faces: {box:number[]; frameIndex:number}[]} | null
        const detection = result?.faces[face.slot]
        if (!detection || !Array.isArray(job.frameDigests)) throw missing()
        const digest = job.frameDigests[detection.frameIndex]
        if (typeof digest !== 'string') throw missing()
        return { fileId: face.fileId, box: detection.box, digest, version: job.updatedAt.getTime() }
      })
    }
    const source = await authorize()
    const image = await faceThumbnail(userId, source.fileId, source.box, source.digest)
    if ((await authorize()).version !== source.version) throw missing()
    res.type('image/webp').send(image)
  })
  return router
}
import { isVideo, mediaAllowsTask } from '../media-task-policy.js'
