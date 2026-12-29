import { Prisma } from '@prisma/client'
import { parseFrameSamplesForProfile } from '../frame-samples.js'
import { isCurrentSourceCompressed, thumbnailVersion, type ThumbnailSource } from '../../media/version.js'
import { missing, type Tx } from '../people-repository.js'
import { getProfile, historicalProfile } from '../profiles.js'
import { albumCard, choiceCards } from './card-page.js'
import type { PeopleCard } from './identity-contract.js'
import {
  activeObservation, type Album, albumTarget, clusterIdentity, fromObservations,
  observationCluster, observationClusterOn, observationOrder, observationScope, type Page, type ReadScope,
} from './read-scope.js'
import type { FaceList, ReadFace } from './views.js'

type FaceRow = Omit<ReadFace, 'core' | 'frameCount' | 'ignored'> & {
  ignored: boolean | number; frameCount: bigint | number; fileIndex?: number; timestampMs?: number
}
type AlbumRow = Omit<FaceRow, 'fileIndex' | 'timestampMs'> & {
  fileIndex?: bigint; frameIndex?: string | null; frameDigests?: unknown
  fileName: string; fileMimeType: string; fileCreatedAt: Date; fileCapturedAt: Date | null; fileGalleryAt: Date
  fileUserId: string; fileProvider: ThumbnailSource['provider']; fileConnectedAccountId: ThumbnailSource['connectedAccountId']
  fileProviderFileId: ThumbnailSource['providerFileId']; fileChecksum: string | null; fileSizeBytes: bigint
  fileThumbnailPositionX: number; fileThumbnailPositionY: number
  fileThumbnailOverrideVersion: string | null; fileThumbnailOverrideSource: string | null; fileCompressedVersion: string | null
  fileStarred: boolean | number; fileMediaWidth: number | null; fileMediaHeight: number | null
}
type Queue = 'review' | 'unassigned' | 'ignored'
type Choice = 'suggestion' | 'alternative'

function albumFile(row: AlbumRow) {
  const source = { id: row.fileId, userId: row.fileUserId, provider: row.fileProvider,
    connectedAccountId: row.fileConnectedAccountId, providerFileId: row.fileProviderFileId, checksum: row.fileChecksum,
    sizeBytes: row.fileSizeBytes, mimeType: row.fileMimeType, thumbnailOverrideVersion: row.fileThumbnailOverrideVersion,
    thumbnailOverrideSource: row.fileThumbnailOverrideSource, compressedVersion: row.fileCompressedVersion }
  return { id: row.fileId, name: row.fileName, mimeType: row.fileMimeType, sizeBytes: String(row.fileSizeBytes),
    createdAt: row.fileCreatedAt.toISOString(), capturedAt: row.fileCapturedAt?.toISOString() ?? null,
    galleryAt: row.fileGalleryAt.toISOString(), thumbnailPositionX: row.fileThumbnailPositionX,
    thumbnailPositionY: row.fileThumbnailPositionY, thumbnailVersion: thumbnailVersion(source),
    compressed: isCurrentSourceCompressed(source), starred: Boolean(row.fileStarred),
    mediaWidth: row.fileMediaWidth, mediaHeight: row.fileMediaHeight }
}

function choiceColumn(choice: Choice) {
  return choice === 'suggestion' ? Prisma.sql`a.suggestion` : Prisma.sql`a.alternative`
}

function allowedChoice(choice: Choice) {
  const column = choiceColumn(choice)
  return Prisma.sql`${column} IS NOT NULL AND ${column}<>'' AND NOT a.confirmed AND NOT a.skipped AND NOT a.ignored
    AND NOT EXISTS (SELECT 1 FROM ai_people_rejections v WHERE v.face_id=a.id
      AND v.user_id=a.user_id AND v.profile_id=a.profile_id AND v.cluster_id=${column})`
}

const faceFields = Prisma.sql`a.id, a.file_id AS fileId, a.profile_id AS profileId,
  a.slot, CASE WHEN a.ignored THEN NULL ELSE a.cluster_id END AS personId, a.confirmed, a.skipped, a.ignored,
  GREATEST(COALESCE(JSON_LENGTH(a.frames),0),1) AS frameCount`

function faceColumns() {
  return Prisma.sql`${faceFields}, f.gallery_at AS date,
    CASE WHEN ${allowedChoice('suggestion')} THEN a.suggestion END AS suggestion,
    CASE WHEN ${allowedChoice('alternative')} THEN a.alternative END AS alternative`
}

function reviewQuery(scope: ReadScope) {
  // WHY: DISTINCT prevents MySQL from merging the eligibility and candidate joins into the Review query block.
  const prefix = Prisma.sql`WITH live_observations AS (
    SELECT DISTINCT a.user_id, a.profile_id, a.id, a.file_id, f.gallery_at,
      a.slot, a.cluster_id, a.confirmed, a.skipped, a.ignored, a.frames, a.suggestion, a.alternative
    ${fromObservations} WHERE ${observationScope(scope)} AND ${activeObservation}
  ), visible_candidates AS (
    SELECT DISTINCT a.user_id, a.profile_id, a.cluster_id
    FROM live_observations a ${observationCluster} ${clusterIdentity}
    WHERE COALESCE(i.hidden,FALSE)=FALSE
  )`
  const source = Prisma.sql`FROM live_observations a
    JOIN visible_candidates suggested ON suggested.user_id=a.user_id AND suggested.profile_id=a.profile_id
      AND suggested.cluster_id=a.suggestion
    JOIN visible_candidates other_choice ON other_choice.user_id=a.user_id
      AND other_choice.profile_id=a.profile_id AND other_choice.cluster_id=a.alternative
    LEFT JOIN ai_clusters c ON ${observationClusterOn} ${clusterIdentity}
    LEFT JOIN ai_people_rejections sr ON sr.user_id=a.user_id AND sr.profile_id=a.profile_id
      AND sr.face_id=a.id AND sr.cluster_id=a.suggestion
    LEFT JOIN ai_people_rejections ar ON ar.user_id=a.user_id AND ar.profile_id=a.profile_id
      AND ar.face_id=a.id AND ar.cluster_id=a.alternative
    WHERE COALESCE(i.hidden,FALSE)=FALSE AND ${activeObservation} AND NOT a.confirmed AND NOT a.skipped
      AND a.suggestion<>'' AND a.alternative<>'' AND sr.face_id IS NULL AND ar.face_id IS NULL`
  return {
    prefix, source, columns: Prisma.sql`${faceFields}, a.gallery_at AS date, a.suggestion, a.alternative`,
    order: Prisma.sql`a.gallery_at DESC, a.file_id, a.profile_id, a.slot, a.id`,
  }
}

function queueQuery(options: ReadScope & { view: Queue }) {
  if (options.view === 'review') return reviewQuery(options)
  if (options.view === 'ignored') return {
    prefix: Prisma.empty, columns: faceColumns(), order: observationOrder,
    source: Prisma.sql`${fromObservations}
      WHERE ${observationScope(options)} AND a.ignored`,
  }
  return {
    prefix: Prisma.empty, columns: faceColumns(), order: observationOrder,
    source: Prisma.sql`${fromObservations}
      WHERE ${observationScope(options)} AND ${activeObservation} AND (a.cluster_id IS NULL OR a.cluster_id='')`,
  }
}

async function queuePage(tx: Tx, options: ReadScope & Page & { view: Queue }) {
  const { prefix, source, columns, order } = queueQuery(options)
  const [count] = await tx.$queryRaw<{ total: bigint }[]>`${prefix} SELECT COUNT(*) AS total ${source}`
  const total = Number(count.total)
  const rows = options.offset >= total ? [] : await tx.$queryRaw<FaceRow[]>`
    ${prefix} SELECT ${columns} ${source}
    ORDER BY ${order} LIMIT ${options.limit} OFFSET ${options.offset}`
  return { person: null, total, rows }
}

function albumScope(options: ReadScope & { album: Album }) {
  return Prisma.sql`${fromObservations} ${observationCluster}
    WHERE ${observationScope(options)} AND ${activeObservation} AND ${albumTarget(options.album)}`
}

function frameTimestamp({ frameIndex, frameDigests, profileId }: {
  frameIndex: string | null | undefined; frameDigests: unknown; profileId: string
}) {
  if (frameIndex == null || !/^(0|[1-9][0-9]*)$/.test(frameIndex)) return undefined
  const index = Number(frameIndex)
  if (!Number.isSafeInteger(index)) return undefined
  const profile = historicalProfile(profileId) ?? getProfile(profileId)
  if (!profile) return undefined
  return parseFrameSamplesForProfile(frameDigests, profile).at(index)?.timestampMs
}

async function albumPage(tx: Tx, options: ReadScope & Page & { album: Album; frames?: '1' | undefined }) {
  const album = await albumCard(tx, options)
  if (album === undefined) throw missing()
  const { person, frameTotal } = album
  const total = options.frames === '1' ? frameTotal : person.photoCount
  const page = options.frames === '1' ? Prisma.sql`
    ranked AS (
      SELECT a.id, DENSE_RANK() OVER (ORDER BY f.gallery_at DESC, a.file_id) - 1 AS fileIndex,
        f.gallery_at, a.file_id, a.profile_id, a.slot ${albumScope(options)}
    ), page_faces AS (
      SELECT id, fileIndex FROM ranked ORDER BY gallery_at DESC, file_id, profile_id, slot, id
      LIMIT ${options.limit} OFFSET ${options.offset}
    )` : Prisma.sql`page_files AS (
      SELECT DISTINCT a.file_id, f.gallery_at ${albumScope(options)}
      ORDER BY f.gallery_at DESC, a.file_id LIMIT ${options.limit} OFFSET ${options.offset}
    )`
  const pageJoin = options.frames === '1' ? Prisma.sql`JOIN page_faces pf ON pf.id=a.id` : Prisma.sql`JOIN page_files pf ON pf.file_id=a.file_id`
  const extraColumns = options.frames === '1' ? Prisma.sql`, pf.fileIndex,
    CASE WHEN a.sample_index>=0 THEN CAST(a.sample_index AS CHAR)
      WHEN JSON_TYPE(JSON_EXTRACT(r.result, CONCAT('$.faces[', a.slot, '].frameIndex'))) = 'INTEGER'
      THEN JSON_UNQUOTE(JSON_EXTRACT(r.result, CONCAT('$.faces[', a.slot, '].frameIndex'))) END AS frameIndex,
    r.frame_digests AS frameDigests` : Prisma.empty
  const albumRows = options.offset >= total ? [] : await tx.$queryRaw<AlbumRow[]>`
    WITH ${page}
    SELECT ${faceColumns()}, f.name AS fileName, f.mime_type AS fileMimeType,
      f.created_at AS fileCreatedAt, f.captured_at AS fileCapturedAt, f.gallery_at AS fileGalleryAt,
      f.user_id AS fileUserId, f.provider AS fileProvider, f.connected_account_id AS fileConnectedAccountId,
      f.provider_file_id AS fileProviderFileId, f.checksum AS fileChecksum, f.size_bytes AS fileSizeBytes,
      f.thumbnailPositionX AS fileThumbnailPositionX, f.thumbnailPositionY AS fileThumbnailPositionY,
      f.thumbnailOverrideVersion AS fileThumbnailOverrideVersion, f.thumbnailOverrideSource AS fileThumbnailOverrideSource,
      f.compressedVersion AS fileCompressedVersion, f.starred AS fileStarred,
      f.media_width AS fileMediaWidth, f.media_height AS fileMediaHeight ${extraColumns} ${fromObservations} ${observationCluster}
    ${pageJoin}
    WHERE ${observationScope(options)} AND ${activeObservation} AND ${albumTarget(options.album)}
    ORDER BY ${observationOrder}`
  const files = new Map<string, ReturnType<typeof albumFile>>()
  for (const row of albumRows) if (!files.has(row.fileId)) files.set(row.fileId, albumFile(row))
  const rows = albumRows.map(row => {
    const { id, fileId, profileId, date, slot, personId, confirmed, skipped, suggestion, alternative, fileIndex } = row
    const face = { id, fileId, profileId, date, slot, personId, confirmed, skipped,
      ignored: Boolean(row.ignored), frameCount: Number(row.frameCount), suggestion, alternative }
    if (fileIndex === undefined) return face
    const timestampMs = frameTimestamp({ frameIndex: row.frameIndex, frameDigests: row.frameDigests, profileId })
    return { ...face, fileIndex: Number(fileIndex), ...(timestampMs === undefined ? {} : { timestampMs }) }
  })
  return { person, total, frameTotal, rows, files: [...files.values()] }
}

function visibleChoice(options: { choices: Map<string, PeopleCard>; id: string | null; profileId: string }) {
  const { choices, id, profileId } = options
  const card = id === null ? undefined : choices.get(id)
  return card?.profileIds.includes(profileId) ? card : null
}

async function hydrateChoices(tx: Tx, options: ReadScope & { rows: FaceRow[] }) {
  const ids = new Set<string>()
  for (const { suggestion, alternative } of options.rows) {
    if (suggestion !== null) ids.add(suggestion)
    if (alternative !== null) ids.add(alternative)
  }
  const choices = await choiceCards(tx, { ...options, ids: [...ids] })
  return options.rows.map(({ suggestion, alternative, ...face }) => ({
    ...face, confirmed: Boolean(face.confirmed), skipped: Boolean(face.skipped), ignored: Boolean(face.ignored),
    frameCount: Number(face.frameCount),
    suggestion: visibleChoice({ choices, id: suggestion, profileId: face.profileId }),
    alternative: visibleChoice({ choices, id: alternative, profileId: face.profileId }),
  }))
}

export async function facePage(tx: Tx, options: ReadScope & FaceList) {
  const { view, personId: id } = options
  if (view === 'review' || view === 'unassigned' || view === 'ignored') {
    const { rows, ...page } = await queuePage(tx, { ...options, view })
    return { ...page, items: await hydrateChoices(tx, { ...options, rows }) }
  }
  if (id === undefined) throw missing()
  const { rows, ...page } = await albumPage(tx, { ...options, album: { kind: view === 'identity' ? view : 'cluster', id } })
  return { ...page, items: await hydrateChoices(tx, { ...options, rows }) }
}
