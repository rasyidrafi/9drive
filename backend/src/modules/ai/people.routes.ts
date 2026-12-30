import { Prisma } from '@prisma/client'
import { Router, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAdmin, requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { galleryResidentGrants } from '../media/thumbnail-batch.js'
import { listWorkers } from './admin-workers.js'
import { access, conflict, locked, writer } from './people-repository.js'
import { deliverFaceThumbnail, registerPeopleThumbnailRoutes, residentPeopleGrants } from './people-thumbnail-routes.js'
import { ActionError } from './people/actions.js'
import type { PeopleConfig } from './people/config.js'
import { deleteDetachedIdentity, searchDetachedIdentities } from './people/detached.js'
import { detachedDelete, detachedQuery, facesQuery, linkPreviewRequest, MAX_NAME_SEARCH_LENGTH, peopleAction, peopleQuery, revision, scopeAction } from './people/identity-contract.js'
import { hintVisibleCovers } from './people-thumbnail-hints.js'
import { editFrameFace, frameFaceAction } from './people/frame-actions.js'
import { editPeople } from './people/identity-edits.js'
import { changePeopleScope, peopleStatus, setPeopleEnabled } from './people/identity-scopes.js'
import { previewLink } from './people/link-preview.js'
import { readFacesPage, readPeoplePage } from './people/read.js'

const snapshot = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
const policy = z.strictObject({ revision, enabled: z.boolean() })
const edit = z.strictObject({ revision, action: peopleAction })

function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid People request.')
  return parsed.data
}

function statusHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const [healthy, workers] = await Promise.all([config.store.healthy().catch(() => false), listWorkers(userId)])
    res.json(await prisma.$transaction(tx => peopleStatus(tx, { userId, config, healthy, workers })))
  }
}

function registerPolicyRoutes(router: Router, config: PeopleConfig) {
  router.put('/policy', async (req: AuthRequest, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(policy, req.body)
    await prisma.$transaction(tx => setPeopleEnabled(tx, { userId, config, ...input }))
    res.json({ revision: input.revision + 1 })
  })
  for (const kind of ['reset', 'retry'] as const) {
    router.post(`/${kind}`, async (req: AuthRequest, res) => {
      const userId = authenticatedUser(req).id
      const selection = parse(scopeAction, req.body)
      await prisma.$transaction(tx => changePeopleScope(tx, { userId, config, selection, kind }))
      res.json({ revision: selection.revision + 1 })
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
      try { await editPeople(tx, { userId, revision: revision + 1, config, action }) }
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

function registerListRoutes(router: Router) {
  async function listPeople(req: AuthRequest, res: Response) {
    const { hidden, ...page } = parse(peopleQuery, req.query)
    const query = req.method === 'POST' ? parse(z.strictObject({ 'q': z.string().max(MAX_NAME_SEARCH_LENGTH) }), req.body).q : ''
    const user = authenticatedUser(req)
    const userId = user.id
    const result = await prisma.$transaction(tx => readPeoplePage(tx, {
      ...page, userId, hidden: hidden === '1', query: query.trim().toLowerCase(),
    }), snapshot)
    const thumbnailGrants = await residentPeopleGrants({ userId, sessionId: user.sessionId }, result.items.flatMap(item => item.coverId != null && item.coverId !== '' ? [{ id: item.coverId }] : []))
    res.json({ ...result, ...(thumbnailGrants.length ? { thumbnailGrants } : {}) })
  }
  router.get('/people', listPeople)
  // WHY: POST keeps names out of proxy access logs and browser URL history.
  router.post('/people/search', listPeople)
  router.get('/faces', async (req: AuthRequest, res: Response) => {
    const page = parse(facesQuery, req.query)
    const user = authenticatedUser(req)
    const userId = user.id
    const result = await prisma.$transaction(tx => readFacesPage(tx, { ...page, userId }), snapshot)
    const files = (page.view === 'person' || page.view === 'identity') && 'files' in result ? result.files : []
    const scope = { userId, sessionId: user.sessionId }
    const [thumbnailGrants, fileThumbnailGrants] = await Promise.all([
      residentPeopleGrants(scope, [
        ...(result.person?.coverId != null && result.person.coverId !== '' ? [{ id: result.person.coverId }] : []),
        ...result.items.flatMap(item => [{ id: item.id, ignored: item.ignored },
          ...[item.suggestion?.coverId, item.alternative?.coverId].flatMap(id => id != null && id !== '' ? [{ id }] : [])]),
      ]),
      files.length ? galleryResidentGrants(scope, files.map(file => file.id)) : Promise.resolve([]),
    ])
    res.json({ ...result, ...(thumbnailGrants.length ? { thumbnailGrants } : {}),
      ...(fileThumbnailGrants.length ? { fileThumbnailGrants } : {}) })
  })
}

function linkPreviewHandler(config: PeopleConfig) {
  return async (req: AuthRequest, res: Response) => {
    const input = parse(linkPreviewRequest, req.body)
    const userId = authenticatedUser(req).id
    res.json(await prisma.$transaction(tx => previewLink(tx, { userId, config, ...input }), snapshot))
  }
}

function registerDetachedRoutes(router: Router) {
  router.post('/detached/search', async (req: AuthRequest, res: Response) => {
    const { 'q': query, ...page } = parse(detachedQuery, req.body)
    const userId = authenticatedUser(req).id
    res.json(await prisma.$transaction(tx => searchDetachedIdentities(tx, { userId, query, ...page }), snapshot))
  })
  router.post('/detached/delete', async (req: AuthRequest, res: Response) => {
    const input = parse(detachedDelete, req.body)
    const userId = authenticatedUser(req).id
    res.json(await prisma.$transaction(tx => deleteDetachedIdentity(tx, { userId, ...input })))
  })
}

function canSendThumbnail(res: Response, signal: AbortSignal): boolean {
  return !signal.aborted && !res.destroyed && !res.writableEnded
}

function thumbnailHandler() {
  return async (req: AuthRequest, res: Response) => {
    const abort = new AbortController()
    const onClose = () => { if (!res.writableEnded) abort.abort() }
    res.once('close', onClose)
    if (!canSendThumbnail(res, abort.signal)) abort.abort()
    try {
      if (!canSendThumbnail(res, abort.signal)) return
      await deliverFaceThumbnail({ req, res, signal: abort.signal })
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      res.off('close', onClose)
    }
  }
}

export function peopleRouter(config: PeopleConfig) {
  const router = Router()
  router.use(privateResponse())
  router.use(requireAuth, requireAdmin)
  router.get('/availability', (_req, res) => { res.json({ available: true }) })
  router.get('/access', async (req: AuthRequest, res) => {
    const { enabled, indexing } = await prisma.$transaction(tx => access(tx, authenticatedUser(req).id))
    res.json({ enabled, indexing })
  })
  router.get('/status', statusHandler(config))
  registerPolicyRoutes(router, config)
  router.post('/actions', actionHandler(config))
  router.post('/faces/:id/frame-action', async (req: AuthRequest, res: Response) => {
    const userId = authenticatedUser(req).id
    const id = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.id)
    const input = parse(frameFaceAction, req.body)
    try {
      const cropId = await prisma.$transaction(tx => editFrameFace(tx, { userId, id, config, ...input }), {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      })
      if (cropId !== null) hintVisibleCovers(userId, [cropId])
    }
    catch (error) { if (error instanceof ActionError) throw conflict(); throw error }
    res.json({ revision: input.revision + 1 })
  })
  router.post('/link-preview', linkPreviewHandler(config))
  registerListRoutes(router)
  registerDetachedRoutes(router)
  registerPeopleThumbnailRoutes(router)
  router.get('/faces/:id/thumbnail', thumbnailHandler())
  return router
}
