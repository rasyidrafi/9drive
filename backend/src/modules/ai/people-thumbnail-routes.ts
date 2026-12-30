import type { Response, Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { maxBatch, revisionSchema, type Scope, type Target } from '../thumbnail-replicas/contract.js'
import { hintReplica, localAvailable, readBatch, readsEnabled, sendBinary } from '../thumbnail-replicas/service.js'
import { resolvePeopleAccess, resolvePeopleCovers, resolvePeoplePublications } from './people-thumbnail-batch.js'
import { peopleThumbnailCache } from './people-thumbnail-cache.js'

const item = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), ignored: z.boolean().optional(), frame: z.int().nonnegative().optional() })
const request = z.strictObject({ items: z.array(item.extend({ known: revisionSchema.optional() })).min(1).max(maxBatch) })
const bytesRequest = z.strictObject({ items: z.array(item.extend({ revision: revisionSchema })).min(1).max(maxBatch) })
type Item = z.infer<typeof item>

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid People request.')
  return result.data
}

function targets(scope: Scope, items: Item[]): Target[] {
  return items.map(({ id, ignored, frame }) => ({ userId: scope.userId, kind: 'people', id, ignored: ignored ?? false,
    ...(frame === undefined ? {} : { frame }) }))
}

export async function resolveCurrentPeople(scope: Scope, items: Item[]) {
  const requested = targets(scope, items)
  return await prisma.$transaction(tx => resolvePeopleCovers({ db: tx, scope, targets: requested }), { isolationLevel: 'RepeatableRead' })
}

export async function currentPeopleAccess(scope: Scope, items: Item[]) {
  const requested = targets(scope, items)
  return await prisma.$transaction(tx => resolvePeopleAccess({ db: tx, scope, targets: requested }), { isolationLevel: 'RepeatableRead' })
}

export async function currentPeoplePublications(scope: Scope, items: Item[]) {
  const requested = targets(scope, items)
  return await prisma.$transaction(tx => resolvePeoplePublications({ db: tx, scope, targets: requested }), { isolationLevel: 'RepeatableRead' })
}

export async function residentPeopleGrants(scope: Scope, items: Item[]) {
  if (!readsEnabled('people') || !items.length) return []
  const seen = new Set<string>()
  const unique = items.filter(entry => {
    const key = JSON.stringify([entry.id, entry.ignored ?? false, entry.frame ?? null])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, maxBatch)
  const covers = await resolveCurrentPeople(scope, unique)
  return covers.flatMap((cover, index) => {
    const entry = unique.at(index)
    return cover && entry && localAvailable(cover) ? [{ ...entry, ignored: entry.ignored ?? false,
      state: 'ready' as const, revision: cover.revision, bytes: cover.artifact.receipt.bytes, digest: cover.artifact.receipt.digest, local: true }] : []
  })
}

const thumbnailQuery = z.strictObject({
  frame: z.string().regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(z.int().nonnegative()).optional(),
  ignored: z.literal('1').optional(),
})

type ThumbnailRequest = { scope: Scope; item: Item; signal: AbortSignal }

function canSend(res: Response, signal: AbortSignal) {
  return !signal.aborted && !res.destroyed && !res.writableEnded
}

async function localThumbnail({ scope, item }: ThumbnailRequest) {
  const initial = await currentPeoplePublications(scope, [item])
  const token = initial.access[0]?.token
  let currentToken = token
  const [body] = await readBatch(initial.covers, async () => {
    const current = await currentPeoplePublications(scope, [item])
    currentToken = current.access[0]?.token
    return current.covers
  })
  return { body, token: token === currentToken ? token : undefined }
}

async function remoteThumbnail({ request, token, res }: { request: ThumbnailRequest; token: string; res: Response }) {
  const { scope, item, signal } = request
  const url = await peopleThumbnailCache.getForFace({ userId: scope.userId, faceId: item.id, signal, frameIndex: item.frame, ignored: item.ignored })
  if (!canSend(res, signal)) return
  if ((await currentPeopleAccess(scope, [item]))[0]?.token !== token)
    throw new HttpError(HTTP.NOT_FOUND, 'PEOPLE_NOT_FOUND', 'People item not found.')
  if (url === null) throw new Error('Unexpected background thumbnail delivery')
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' })
  res.status(HTTP.FOUND).set('Location', url).end()
}

function thumbnailRequest(req: AuthRequest, signal: AbortSignal): ThumbnailRequest {
  const user = authenticatedUser(req)
  const id = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.id)
  const { frame, ignored } = parse(thumbnailQuery, req.query)
  const scope = { userId: user.id, sessionId: user.sessionId }
  const item = { id, ignored: ignored === '1', ...(frame === undefined ? {} : { frame }) }
  return { scope, item, signal }
}

export async function deliverFaceThumbnail({ req, res, signal }: { req: AuthRequest; res: Response; signal: AbortSignal }) {
  const request = thumbnailRequest(req, signal)
  const { scope, item } = request
  const local = readsEnabled('people') ? await localThumbnail(request) : undefined
  if (local?.body && canSend(res, signal)) {
    res.set({ 'Cache-Control': 'private, no-store', 'Content-Type': 'image/webp', 'Referrer-Policy': 'no-referrer' })
    res.send(local.body)
    return
  }
  if (!canSend(res, signal)) return
  const token = local === undefined ? (await currentPeopleAccess(scope, [item]))[0]?.token : local.token
  if (token === undefined) throw new HttpError(HTTP.NOT_FOUND, 'PEOPLE_NOT_FOUND', 'People item not found.')
  await remoteThumbnail({ request, token, res })
}

export function registerPeopleThumbnailRoutes(router: Router) {
  router.post('/faces/thumbnails', async (req: AuthRequest, res) => {
    const user = authenticatedUser(req)
    const scope = { userId: user.id, sessionId: user.sessionId }
    const { items } = parse(request, req.body)
    const requested = targets(scope, items)
    const result = await prisma.$transaction(async tx => {
      const { covers, authorized, deliveries } = await resolvePeoplePublications({ db: tx, scope, targets: requested, delivery: items })
      return items.map((entry, index) => {
        const { known: _known, ...identity } = entry
        const base = { ...identity, ignored: entry.ignored ?? false }
        const cover = covers.at(index)
        const delivery = deliveries.at(index)
        if (!cover || !delivery) return { ...base, state: authorized.at(index) ? 'resolve' : 'denied' }
        const target = requested.at(index)
        if (!('local' in delivery) && target) { try { hintReplica(target) } catch { /* WHY: Warming is best effort. */ } }
        return { ...base, state: 'ready', revision: cover.revision, bytes: cover.artifact.receipt.bytes, digest: cover.artifact.receipt.digest, ...delivery }
      })
    }, { isolationLevel: 'RepeatableRead' })
    res.json({ items: result })
  })
  router.post('/faces/thumbnail-bytes', async (req: AuthRequest, res) => {
    const user = authenticatedUser(req)
    const scope = { userId: user.id, sessionId: user.sessionId }
    const { items } = parse(bytesRequest, req.body)
    const resolve = async () => (await resolveCurrentPeople(scope, items)).map((cover, index) =>
      cover?.revision === items.at(index)?.revision ? cover : undefined)
    const covers = readsEnabled('people') ? await resolve() : items.map(() => undefined)
    sendBinary(res, await readBatch(covers, resolve))
  })
}
