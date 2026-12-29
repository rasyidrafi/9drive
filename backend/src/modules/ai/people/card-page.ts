import { Prisma } from '@prisma/client'
import type { Tx } from '../people-repository.js'
import type { PeopleCard } from './identity-contract.js'
import {
  type Album, albumTarget, clusterIdentity, fromObservations, observationCluster,
  activeObservation, observationScope, type Page, type ReadScope,
} from './read-scope.js'

export type CardList = Page & { hidden: boolean; query: string; mode: 'unified' | 'byProfile' }

type CardSelector =
  | { type: 'grid'; hidden: boolean; query: string; mode: CardList['mode'] }
  | { type: 'album'; album: Album }
  | { type: 'choices'; ids: string[] }

function cardFilter(selector: CardSelector) {
  switch (selector.type) {
    case 'album': return albumTarget(selector.album)
    case 'choices': return Prisma.sql`COALESCE(i.hidden,FALSE)=FALSE AND c.id IN (
      SELECT CONVERT(target.id USING utf8mb4) COLLATE utf8mb4_unicode_ci
      FROM JSON_TABLE(${JSON.stringify(selector.ids)}, '$[*]' COLUMNS (id VARCHAR(36) PATH '$')) AS target
    )`
    case 'grid': return gridFilter(selector)
  }
}

function gridFilter({ hidden, query }: Pick<CardList, 'hidden' | 'query'>) {
  const search = query === '' ? Prisma.empty : Prisma.sql`
    AND LOCATE(CAST(${query} AS BINARY), CAST(LOWER(COALESCE(i.name,'')) AS BINARY))>0`
  return Prisma.sql`COALESCE(i.hidden,FALSE)=${hidden} ${search}`
}

function isUnified(selector: CardSelector) {
  if (selector.type === 'grid') return selector.mode === 'unified'
  return selector.type === 'album' && selector.album.kind === 'identity'
}

function cardMembers(scope: ReadScope & { selector: CardSelector }) {
  const { selector } = scope
  const identity = isUnified(selector) ? Prisma.sql`c.identity_id IS NOT NULL` : Prisma.sql`FALSE`
  return Prisma.sql`
    SELECT IF(${identity}, 'identity', 'cluster') AS kind, IF(${identity}, c.identity_id, c.id) AS card_id,
      c.identity_id, i.name, COALESCE(i.hidden,FALSE) AS hidden,
      IF(${identity}, FALSE, c.provisional) AS provisional, i.cover_id AS manual_id,
      a.id AS face_id, a.file_id, a.profile_id, a.cluster_id, a.slot, a.confirmed, a.core, f.gallery_at
    ${fromObservations} ${observationCluster} ${clusterIdentity}
    WHERE ${observationScope(scope)} AND ${activeObservation} AND ${cardFilter(selector)}`
}

type CardRow = Omit<PeopleCard, 'photoCount' | 'profileIds' | 'clusterIds'> & {
  photoCount: bigint
  frameTotal?: bigint
  members: { clusterId: string; profileId: string }[]
}
type CardPageRow = { total: bigint } & (CardRow | { id: null })

function cardFromRow({ members, photoCount, frameTotal: _frameTotal, hidden, provisional, manualCover, ...card }: CardRow): PeopleCard {
  return {
    ...card, hidden: Boolean(hidden), provisional: Boolean(provisional), manualCover: Boolean(manualCover),
    photoCount: Number(photoCount), clusterIds: members.map(member => member.clusterId).sort(),
    profileIds: [...new Set(members.map(member => member.profileId))].sort(),
  }
}

async function cardPage(tx: Tx, options: ReadScope & Page & { selector: CardSelector }) {
  const album = options.selector.type === 'album'
  const frameCount = album ? Prisma.sql`, COUNT(*) AS frame_count` : Prisma.empty
  const frameColumn = album ? Prisma.sql`, pc.frame_count AS frameTotal` : Prisma.empty
  const nameOrder = options.selector.type === 'grid'
    ? Prisma.sql`NULLIF(TRIM(pc.name), '') IS NULL, NULLIF(TRIM(pc.name), '') COLLATE utf8mb4_unicode_ci,`
    : Prisma.empty
  const order = Prisma.sql`${nameOrder} pc.photo_count DESC, pc.card_id, pc.kind`
  const rows = await tx.$queryRaw<CardPageRow[]>`
    WITH live_members AS (${cardMembers(options)}), card_counts AS (
      SELECT kind, card_id, identity_id, name, hidden, provisional, COUNT(DISTINCT file_id) AS photo_count ${frameCount}
      FROM live_members GROUP BY kind, card_id, identity_id, name, hidden, provisional
    ), page_cards AS (
      SELECT pc.* FROM card_counts pc ORDER BY ${order} LIMIT ${options.limit} OFFSET ${options.offset}
    ), page_members AS (
      SELECT m.* FROM live_members m JOIN page_cards pc ON pc.kind=m.kind AND pc.card_id=m.card_id
    ), ranked_covers AS (
      SELECT kind, card_id, face_id, COALESCE(manual_id=face_id,FALSE) AS manual_cover,
        ROW_NUMBER() OVER (PARTITION BY kind, card_id ORDER BY COALESCE(manual_id=face_id,FALSE) DESC,
          confirmed DESC, core DESC, profile_id, gallery_at DESC, file_id, slot, face_id) AS cover_position
      FROM page_members
    ), card_membership AS (
      SELECT kind, card_id, JSON_ARRAYAGG(JSON_OBJECT('clusterId', cluster_id, 'profileId', profile_id)) AS members
      FROM (SELECT DISTINCT kind, card_id, cluster_id, profile_id FROM page_members) AS memberships
      GROUP BY kind, card_id
    )
    SELECT totals.total, pc.card_id AS id, pc.kind, pc.identity_id AS identityId,
      pc.name, pc.hidden, pc.provisional, pc.photo_count AS photoCount ${frameColumn},
      rc.face_id AS coverId, rc.manual_cover AS manualCover, cm.members
    FROM (SELECT COUNT(*) AS total FROM card_counts) AS totals
    LEFT JOIN page_cards pc ON TRUE
    LEFT JOIN ranked_covers rc ON rc.kind=pc.kind AND rc.card_id=pc.card_id AND rc.cover_position=1
    LEFT JOIN card_membership cm ON cm.kind=pc.kind AND cm.card_id=pc.card_id
    ORDER BY ${order}`
  return {
    total: Number(rows[0].total),
    frameTotal: rows[0].id === null || rows[0].frameTotal === undefined ? undefined : Number(rows[0].frameTotal),
    items: rows.flatMap(({ total: _total, ...row }) => row.id === null ? [] : [cardFromRow(row)]),
  }
}

export async function gridCardPage(tx: Tx, options: ReadScope & CardList) {
  const { hidden, query, mode } = options
  const { frameTotal: _frameTotal, ...page } = await cardPage(tx, { ...options, selector: { type: 'grid', hidden, query, mode } })
  return page
}

export async function albumCard(tx: Tx, options: ReadScope & { album: Album }) {
  const page = await cardPage(tx, { ...options, offset: 0, limit: 1, selector: { type: 'album', album: options.album } })
  const person = page.items.at(0)
  if (person === undefined) return undefined
  if (page.frameTotal === undefined) throw new Error('Missing album observation count')
  return { person, frameTotal: page.frameTotal }
}

export async function choiceCards(tx: Tx, options: ReadScope & { ids: string[] }) {
  const { ids, ...scope } = options
  if (ids.length === 0) return new Map<string, PeopleCard>()
  const page = await cardPage(tx, { ...scope, offset: 0, limit: ids.length, selector: { type: 'choices', ids } })
  return new Map(page.items.map(card => [card.id, card]))
}
