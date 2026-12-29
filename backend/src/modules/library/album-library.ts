import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { ownerPresentations, type OwnerPresentation, type PresentationSource } from '../files/file-route-presentation.js'
import { type ThumbnailSource, thumbnailVersion } from '../media/version.js'

// DESIGN: Album membership counts and additions use the same active, owned media definition as kind=media.
const mediaFilter: Prisma.FileWhereInput = {
  OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }],
}

type AlbumCover = ThumbnailSource & {
  presentation?: OwnerPresentation
  albumId: string
  mediaCount: bigint
  thumbnailPositionX: number
  thumbnailPositionY: number
}

function coverVersion(cover: AlbumCover) {
  const version = thumbnailVersion(cover)
  const { presentation } = cover
  return presentation && presentation.outcome !== 'NORMAL' ? `${version}.${presentation.version}` : version
}

export function serializeAlbum(album: { id: string; name: string }, cover?: AlbumCover) {
  return {
    id: album.id,
    name: album.name,
    count: Number(cover?.mediaCount ?? 0),
    coverFileId: cover?.id ?? null,
    coverThumbnailVersion: cover ? coverVersion(cover) : null,
    coverThumbnailPositionX: cover?.thumbnailPositionX ?? null,
    coverThumbnailPositionY: cover?.thumbnailPositionY ?? null,
  }
}

/* DESIGN: One bounded result per album in /gallery order. Rank only keys so count and cover
 * share a snapshot without a second file scan; owner-scope both sides to hide corrupt links. */
export async function albumCovers(userId: string, albumId?: string) {
  const covers = await prisma.$queryRaw<(AlbumCover & PresentationSource)[]>(Prisma.sql`
    SELECT ranked.albumId, ranked.mediaCount, cover.id, cover.user_id AS userId, cover.provider,
           cover.connected_account_id AS connectedAccountId, cover.provider_file_id AS providerFileId,
           cover.checksum, cover.size_bytes AS sizeBytes, cover.mime_type AS mimeType,
           cover.status, cover.deleted_at AS deletedAt, cover.pending_sha256 AS pendingSha256, cover.content_sha256 AS contentSha256,
           cover.thumbnailOverrideVersion, cover.thumbnailOverrideSource, cover.thumbnailPositionX, cover.thumbnailPositionY
    FROM (
      SELECT af.album_id AS albumId, f.id,
             COUNT(*) OVER (PARTITION BY af.album_id) AS mediaCount,
             ROW_NUMBER() OVER (PARTITION BY af.album_id ORDER BY f.gallery_at DESC, f.id DESC) AS coverRank
      FROM album_files af
      INNER JOIN albums a ON a.id = af.album_id AND a.user_id = ${userId}
      INNER JOIN files f ON f.id = af.file_id AND f.user_id = ${userId} AND f.status = 'active' AND f.deleted_at IS NULL
      WHERE (f.mime_type LIKE 'image/%' OR f.mime_type LIKE 'video/%')
        ${albumId !== undefined && albumId !== '' ? Prisma.sql`AND a.id = ${albumId}` : Prisma.empty}
    ) ranked
    INNER JOIN files cover ON cover.id = ranked.id
    WHERE ranked.coverRank = 1
  `)
  const presentations = await ownerPresentations(userId, [...new Map(covers.map(cover => [cover.id, cover])).values()])
  return new Map(covers.map(cover => [cover.albumId, { ...cover, presentation: presentations.get(cover.id) }]))
}

export function albumNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'ALBUM_NOT_FOUND', 'Album not found.')
}

export async function findOwnedAlbum(userId: string, albumId: string) {
  const album = await prisma.album.findFirst({
    where: { id: albumId, userId },
    select: { id: true, name: true },
  })
  if (!album) throw albumNotFound()
  return album
}

export function countActiveMediaInAlbum(userId: string, albumId: string) {
  return prisma.albumFile.count({
    where: { albumId, album: { userId }, file: { userId, status: 'active', ...mediaFilter } },
  })
}

async function eligibleAlbumFileIds(userId: string, fileIds: string[]) {
  const files = await prisma.file.findMany({
    where: { id: { in: fileIds }, userId, status: 'active', ...mediaFilter },
    select: { id: true },
  })
  const eligible = new Set(files.map((file) => file.id))
  return fileIds.filter((id) => eligible.has(id))
}

type AlbumScope = { userId: string; albumId: string }

async function addEligibleFiles(scope: AlbumScope, ids: string[]) {
  const fileIds = await eligibleAlbumFileIds(scope.userId, ids)
  if (fileIds.length === 0) return
  await prisma.albumFile.createMany({
    data: fileIds.map((fileId) => ({ albumId: scope.albumId, fileId })),
    skipDuplicates: true,
  })
}

export async function updateAlbumMembership(
  scope: AlbumScope,
  batch: { action: 'add' | 'remove'; fileIds: string[] },
) {
  // DESIGN: Duplicates, stale IDs, and empty batches are safe to replay.
  const fileIds = [...new Set(batch.fileIds)]
  if (fileIds.length === 0) return
  if (batch.action === 'add') {
    await addEligibleFiles(scope, fileIds)
    return
  }
  // WHY: Scope removal to the owned album but allow cleaning up links to formerly eligible files, e.g. Trash.
  await prisma.albumFile.deleteMany({
    where: { albumId: scope.albumId, album: { userId: scope.userId }, fileId: { in: fileIds } },
  })
}
