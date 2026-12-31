import type { Request, Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { assertThumbnailVersion } from '../media/delivery.js'
import { directPlayback } from '../renditions/direct.js'
import { assertInlinePlaybackReady, deliverMedia, deliverMedium } from '../renditions/delivery.js'
import { artifactDirectory, readManifest, renditionVersion } from '../renditions/queue.js'
import { issueOriginalAttachment, issuePreview, resolveOriginalAttachment, resolvePreview } from '../renditions/session.js'
import { redirectToStorage } from './signed-file.js'

const cacheControl = 'Cache-Control'
const privateNoStore = 'private, no-store'

type DirectPlaybackMode = 'always' | 'auto' | 'never'
type PublishedPlayback = Awaited<ReturnType<typeof readManifest>>

function directPlaybackMode(value: unknown): DirectPlaybackMode {
  if (value === undefined) return 'always'
  if (value === 'auto') return 'auto'
  if (value === '1' || value === 'true') return 'always'
  return 'never'
}

async function publishedPlaybackManifest(file: Parameters<typeof artifactDirectory>[0]): Promise<PublishedPlayback> {
  try {
    const directory = artifactDirectory(file)
    return await readManifest(directory, renditionVersion(file))
  } catch {
    return undefined
  }
}

function manifestAllowsDirect(manifest: PublishedPlayback): boolean {
  return manifest?.safeOriginal === true || (manifest?.state === 'ready' && ((manifest.remux ?? manifest.hls ?? '') !== ''))
}

function manifestNeedsDirectByDefault(manifest: PublishedPlayback): boolean {
  return manifest?.safeOriginal === true && (manifest.hls ?? '') === '' && (manifest.remux ?? '') === ''
}

async function requestDirectPlayback({ file, res, mode }: {
  file: Parameters<typeof directPlayback>[0]; res: Response; mode: DirectPlaybackMode
}) {
  if (res.destroyed) return undefined
  const abort = new AbortController()
  const onClose = () => abort.abort()
  res.once('close', onClose)
  try {
    const manifest = await publishedPlaybackManifest(file)
    if (abort.signal.aborted || !manifestAllowsDirect(manifest) || (mode !== 'always' && !manifestNeedsDirectByDefault(manifest))) {
      return undefined
    }
    return await directPlayback(file, { signal: abort.signal })
  } finally {
    res.removeListener('close', onClose)
  }
}

export async function redirectPreview(req: Request, res: Response) {
  res.set(cacheControl, privateNoStore)
  const file = await resolvePreview(String(req.params.token))
  await assertInlinePlaybackReady(file)
  return await redirectToStorage(file, { res, disposition: 'inline' })
}

export async function deliverPreviewAsset(req: Request, res: Response) {
  res.set(cacheControl, privateNoStore)
  const refresh = () => resolvePreview(String(req.params.token))
  const file = await refresh()
  const asset = Array.isArray(req.params.asset) ? req.params.asset : [req.params.asset]
  return await deliverMedia(file, { parts: asset, res, refresh })
}

export async function deliverFileMedium(req: AuthRequest, res: Response) {
  res.set(cacheControl, privateNoStore).vary('Authorization')
  const file = await prisma.file.findFirst({
    where: {
      id: String(req.params.id),
      userId: authenticatedUser(req).id,
      status: 'active',
      deletedAt: null,
      mimeType: { startsWith: 'image/' },
      connectedAccount: { status: 'connected' },
    },
  })
  if (!file) return res.status(HTTP.NOT_FOUND).end()
  if (req.query.v !== undefined) {
    if (typeof req.query.v !== 'string') return res.status(HTTP.BAD_REQUEST).end()
    assertThumbnailVersion(file, req.query.v)
  }
  return await deliverMedium(file, res)
}

export async function createPreviewToken(req: AuthRequest, res: Response) {
  const user = authenticatedUser(req)
  const file = await prisma.file.findFirstOrThrow({
    where: {
      id: String(req.params.id),
      userId: user.id,
      status: 'active',
      deletedAt: null,
      connectedAccount: { status: 'connected' },
    },
  })
  const restricted = file.pendingSha256 !== null
  const preview = issuePreview(file, user.sessionId)
  const video = file.mimeType.startsWith('video/')
  const mode = directPlaybackMode(req.query.direct)
  const direct = !restricted && video && file.provider === 's3' && mode !== 'never'
    ? await requestDirectPlayback({ file, res, mode }) : undefined
  if (res.destroyed) return
  return res
    .status(HTTP.CREATED)
    .set(cacheControl, 'no-store')
    .json({
      ...preview,
      animationDelaysMs: restricted ? undefined : file.animationDelaysMs ?? undefined,
      ...(direct && { directUrl: direct.url, directExpiresAt: direct.expiresAt }),
    })
}

export async function createOriginalAttachment(req: AuthRequest, res: Response) {
  const user = authenticatedUser(req)
  const file = await prisma.file.findFirstOrThrow({ where: { id: String(req.params.id), userId: user.id,
    status: 'active', deletedAt: null, connectedAccount: { status: 'connected' } } })
  return res.status(HTTP.CREATED).set(cacheControl, 'no-store').json(issueOriginalAttachment(file, user.sessionId))
}

export async function redirectOriginalAttachment(req: Request, res: Response) {
  const file = await resolveOriginalAttachment(String(req.params.token))
  res.set(cacheControl, privateNoStore).set('Referrer-Policy', 'no-referrer')
  return await redirectToStorage(file, { res, disposition: 'attachment' })
}

export async function downloadFile(req: AuthRequest, res: Response) {
  const file = await prisma.file.findFirstOrThrow({
    where: { id: String(req.params.id), userId: authenticatedUser(req).id, status: 'active', deletedAt: null, connectedAccount: { status: 'connected' } },
    include: { connectedAccount: true },
  })
  return await redirectToStorage(file, {
    res,
    disposition: 'attachment',
  })
}
