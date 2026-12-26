import { Router, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAdmin, requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { authorizedThumbnailSource } from './people-thumbnail-access.js'
import { actionSchema, ActionError, applyAction } from './people/actions.js'
import type { PeopleConfig } from './people/config.js'
import { access, conflict, inventory, locked, missing, save, writer, type Tx } from './people-repository.js'
import { listWorkers } from './admin-workers.js'
import { historyStatus, latest, recordOperation } from './people/operations.js'
import { mergeQuestions } from './people/questions.js'
import { undoOperation } from './people/history.js'
import { indexingStatus } from './people-source-work.js'
import { scheduleEdit } from './people/work.js'
import type { Action, Book } from './people/types.js'
import { peopleThumbnailCache } from './people-thumbnail-cache.js'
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
    const [healthy, workers] = await Promise.all([config.store.healthy().catch(() => false), listWorkers(userId)])
    const workerAvailable = workers.some(worker => worker.online && worker.grants.some(grant => grant.task === 'face.analysis'))
    res.json(await prisma.$transaction(async tx => {
      const { enabled, indexing, state, revision } = await access(tx, userId)
      const basic = { enabled, indexing, revision, healthy, workerAvailable,
        lastSyncAt: state?.lastSyncAt ?? null, failed: state?.failed ? 1 : 0 }
      if (!enabled || !indexing || !state) return { ...basic, pending: 0, pendingIndex: 0, processed: 0, review: 0,
        history: [], mergeQuestions: [], undoConflict: null, canUndo: false }
      const data = await inventory(tx, { userId, config })
      const queued = await tx.aiPeopleWork.count({ where: { userId } })
      const { pendingIndex, failed } = await indexingStatus(tx, userId)
      const { people, review } = views(data)
      const questions = await mergeQuestions(tx, { userId, data, people })
      return { ...basic, pending: queued + data.need.length, pendingIndex, failed: failed + basic.failed,
        processed: data.active.size, review: review + questions.length, mergeQuestions: questions,
        ...await historyStatus(tx, { userId, data }) }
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
          await tx.aiPeopleOperation.deleteMany({ where: { userId } })
          await tx.aiPeopleSource.deleteMany({ where: { userId } })
          await tx.aiPerson.deleteMany({ where: { userId } })
        }
        await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, enabled,
          workKey: null, cursor: null, failed: false, ...(kind === 'reset' ? { lastSyncAt: null } : {}) } })
      })
      res.json({ revision: revision + 1 })
    })
  }
}

function affectedFaces(next: Book, delta: Awaited<ReturnType<typeof save>>) {
  const affected = new Set(Object.keys(delta.faces))
  const people = new Set(Object.keys(delta.people))
  for (const face of Object.values(next.faces)) {
    if (face.personId !== null && people.has(face.personId) && (face.confirmed || face.core)) affected.add(face.id)
  }
  return affected
}

async function editBook(tx: Tx, { userId, revision, config, action }: {
  userId: string; revision: number; config: PeopleConfig; action: Action
}) {
  const { book, active } = await inventory(tx, { userId, config })
  const operation = action.type === 'undo' ? await latest(tx, userId) : null
  if (action.type === 'undo' && !operation) throw conflict()
  const next = operation ? undoOperation(book, { active, entry: operation.entry }) : applyAction(book, { action, active })
  const delta = await save(tx, { userId, before: book, after: next })
  if (operation) await tx.aiPeopleOperation.delete({ where: { userId, id: operation.id } })
  else await recordOperation(tx, { userId, revision, kind: action.type, before: book, after: next,
    merge: action.type === 'merge' ? action : undefined })
  if (action.type !== 'cover' && action.type !== 'skip')
    await scheduleEdit(tx, { userId, revision, active, ids: affectedFaces(next, delta) })
}

function actionHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const { revision, action } = parse(edit, req.body)
    await prisma.$transaction(async tx => {
      const owner = await writer(tx, { userId, revision })
      if (!owner.enabled || !owner.indexing) throw locked()
      try { await editBook(tx, { userId, revision: revision + 1, config, action }) }
      catch (error) {
        if (error instanceof ActionError && action.type === 'undo') throw new HttpError(HTTP.CONFLICT, 'PEOPLE_UNDO_CONFLICT', error.message)
        if (error instanceof ActionError) throw conflict()
        throw error
      }
      await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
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

function canSendThumbnail(res: Response, signal: AbortSignal): boolean {
  return !signal.aborted && !res.destroyed && !res.writableEnded
}

function sameThumbnailSource(
  left: { version: number; fileId: string; digest: string },
  right: { version: number; fileId: string; digest: string },
): boolean {
  return left.version === right.version && left.fileId === right.fileId && left.digest === right.digest
}

function thumbnailHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const abort = new AbortController()
    const onClose = () => { if (!res.writableEnded) abort.abort() }
    res.once('close', onClose)
    if (!canSendThumbnail(res, abort.signal)) abort.abort()
    try {
      if (!canSendThumbnail(res, abort.signal)) return
      const userId = authenticatedUser(req).id
      const id = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.id)
      const lookup = { id, userId }
      const source = await authorizedThumbnailSource(config, lookup)
      if (!canSendThumbnail(res, abort.signal)) return
      const image = await peopleThumbnailCache.get(
        { userId, fileId: source.fileId, faceId: id },
        { box: source.box, digest: source.digest, version: source.version, signal: abort.signal },
      )
      if (!canSendThumbnail(res, abort.signal)) return
      const current = await authorizedThumbnailSource(config, lookup)
      if (!sameThumbnailSource(current, source)) throw missing()
      if (!canSendThumbnail(res, abort.signal)) return
      res.type('image/webp').send(image)
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      res.off('close', onClose)
    }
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
