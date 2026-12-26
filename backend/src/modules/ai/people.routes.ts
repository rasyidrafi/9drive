import { Prisma } from '@prisma/client'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAdmin, requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { authorizedThumbnailSource } from './people-thumbnail-access.js'
import { actionSchema, ActionError, applyAction } from './people/actions.js'
import type { PeopleConfig } from './people/config.js'
import { access, conflict, inventory, locked, missing, restore, save, writer } from './people-repository.js'
import { work } from './people-sync.js'
import { faceThumbnail } from './people-thumbnail.js'
import { views } from './people/views.js'

const MAX_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 40
const MAX_NAME_SEARCH_LENGTH = 191
const revision = z.int().nonnegative()
const version = z.strictObject({ revision })
const policy = version.extend({ enabled: z.boolean() })
const edit = version.extend({ action: actionSchema })
const page = { offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE) }
const peopleQuery = z.strictObject({ ...page, hidden: z.enum(['0','1']).default('0') })
const facesQuery = z.strictObject({ ...page, view: z.enum(['person','review','unassigned']), personId: z.uuid().optional() })
function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid People request.')
  return parsed.data
}

function statusHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const healthy = await config.store.healthy().catch(() => false)
    res.json(await prisma.$transaction(async tx => {
      const { enabled, indexing, state, revision } = await access(tx, userId)
      const basic = { enabled, indexing, revision, healthy, calibrated: config.rules.size === config.spaces.length,
        lastSyncAt: state?.lastSyncAt ?? null, failed: state?.failed ? 1 : 0 }
      if (!enabled || !indexing || !state) return { ...basic, pending: 0, processed: 0, review: 0, canUndo: false }
      const data = await inventory(tx, { userId, config })
      return { ...basic, pending: work(config, { data, state }).pending, processed: data.active.size,
        review: views(data).review, canUndo: Boolean(state.undo) }
    }))
  }
}

function registerPolicyRoutes(router: Router) {
  for (const kind of ['policy','reset','retry'] as const) {
    const register = kind === 'policy' ? router.put.bind(router) : router.post.bind(router)
    register(`/${kind}`, async (req: AuthRequest, res) => {
      const userId = authenticatedUser(req).id
      const { revision, enabled } = kind === 'policy'
        ? parse(policy, req.body)
        : { ...parse(version, req.body), enabled: kind === 'retry' }
      await prisma.$transaction(async tx => {
        const owner = await writer(tx, { userId, revision })
        if (enabled && (!owner.indexing || (kind === 'retry' && !owner.enabled))) throw locked()
        if (kind === 'reset') {
          await tx.aiPeopleSource.deleteMany({ where: { userId } })
          await tx.aiPerson.deleteMany({ where: { userId } })
        }
        await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, enabled,
          workKey: null, cursor: null, failed: false, ...(kind === 'reset' ? { undo: Prisma.DbNull, lastSyncAt: null } : {}) } })
      })
      res.json({ revision: revision + 1 })
    })
  }
}

function actionHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const { revision, action } = parse(edit, req.body)
    await prisma.$transaction(async tx => {
      const owner = await writer(tx, { userId, revision })
      if (!owner.enabled || !owner.indexing) throw locked()
      const { book, active } = await inventory(tx, { userId, config })
      const undoing = action.type === 'undo'
      let next
      try { next = undoing ? restore(book, { active, entry: owner.state?.undo }) : applyAction(book, { action, active }) }
      catch (error) {
        if (error instanceof ActionError) throw conflict()
        throw error
      }
      const delta = await save(tx, { userId, before: book, after: next })
      await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 },
        undo: undoing ? Prisma.DbNull : delta,
        ...(['rename', 'hide', 'cover', 'skip'].includes(action.type) ? {} : { workKey: null, cursor: null }) } })
    })
    res.json({ revision: revision + 1 })
  }
}

function registerListRoutes(router: Router, config: PeopleConfig) {
  async function read(userId: string) {
    return await prisma.$transaction(async tx => {
      const owner = await access(tx, userId)
      if (!owner.enabled || !owner.indexing) throw locked()
      return { revision: owner.revision, ...views(await inventory(tx, { userId, config })) }
    })
  }
  async function listPeople(req: AuthRequest, res: Response) {
    const { offset, limit, hidden } = parse(peopleQuery, req.query)
    const query = req.method === 'POST' ? parse(z.strictObject({ 'q': z.string().max(MAX_NAME_SEARCH_LENGTH) }), req.body).q : ''
    const normalizedQuery = query.trim().toLowerCase()
    const { people, revision } = await read(authenticatedUser(req).id)
    const matches = people.filter(person => person.hidden === (hidden === '1') && (person.name ?? '').toLowerCase().includes(normalizedQuery))
    res.json({ revision, total: matches.length, items: matches.slice(offset, offset + limit) })
  }
  router.get('/people', listPeople)
  // WHY: POST keeps names out of proxy access logs and browser URL history.
  router.post('/people/search', listPeople)
  router.get('/faces', async (req: AuthRequest, res) => {
    const { view, personId, offset, limit } = parse(facesQuery, req.query)
    const { list, revision } = await read(authenticatedUser(req).id)
    res.json({ revision, ...list({ view, personId, offset, limit }) })
  })
}

function thumbnailHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const id = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.id)
    const lookup = { id, userId }
    const source = await authorizedThumbnailSource(config, lookup)
    const image = await faceThumbnail({ userId, fileId: source.fileId }, { box: source.box, digest: source.digest })
    if ((await authorizedThumbnailSource(config, lookup)).version !== source.version) throw missing()
    res.type('image/webp').send(image)
  }
}

export function peopleRouter(config: PeopleConfig) {
  const router = Router()
  router.use(requireAuth, requireAdmin)
  router.get('/availability', (_req, res) => { res.json({ available: true }) })
  router.get('/status', statusHandler(config))
  registerPolicyRoutes(router)
  router.post('/actions', actionHandler(config))
  registerListRoutes(router, config)
  router.get('/faces/:id/thumbnail', thumbnailHandler(config))
  return router
}
