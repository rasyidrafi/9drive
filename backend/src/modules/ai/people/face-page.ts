import { Prisma } from '@prisma/client'
import { missing, type Tx } from '../people-repository.js'
import { albumCard, choiceCards } from './card-page.js'
import type { PeopleCard } from './identity-contract.js'
import {
  type Album, albumTarget, clusterIdentity, fromObservations,
  observationCluster, observationClusterOn, observationOrder, observationScope, type Page, type ReadScope,
} from './read-scope.js'
import type { FaceList, ReadFace } from './views.js'

type FaceRow = Omit<ReadFace, 'core'>
type Queue = 'review' | 'unassigned'
type Choice = 'suggestion' | 'alternative'

function choiceColumn(choice: Choice) {
  return choice === 'suggestion' ? Prisma.sql`a.suggestion` : Prisma.sql`a.alternative`
}

function allowedChoice(choice: Choice) {
  const column = choiceColumn(choice)
  return Prisma.sql`${column} IS NOT NULL AND ${column}<>'' AND NOT a.confirmed AND NOT a.skipped
    AND NOT EXISTS (SELECT 1 FROM ai_people_rejections v WHERE v.face_id=a.id
      AND v.user_id=a.user_id AND v.profile_id=a.profile_id AND v.cluster_id=${column})`
}

const faceFields = Prisma.sql`a.id, a.file_id AS fileId, a.profile_id AS profileId,
  a.slot, a.cluster_id AS personId, a.confirmed, a.skipped`

function faceColumns() {
  return Prisma.sql`${faceFields}, f.gallery_at AS date,
    CASE WHEN ${allowedChoice('suggestion')} THEN a.suggestion END AS suggestion,
    CASE WHEN ${allowedChoice('alternative')} THEN a.alternative END AS alternative`
}

function reviewQuery(scope: ReadScope) {
  // WHY: DISTINCT prevents MySQL from merging the eligibility and candidate joins into the Review query block.
  const prefix = Prisma.sql`WITH live_observations AS (
    SELECT DISTINCT a.user_id, a.profile_id, a.id, a.file_id, f.gallery_at,
      a.slot, a.cluster_id, a.confirmed, a.skipped, a.suggestion, a.alternative
    ${fromObservations} WHERE ${observationScope(scope)}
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
    WHERE COALESCE(i.hidden,FALSE)=FALSE AND NOT a.confirmed AND NOT a.skipped
      AND a.suggestion<>'' AND a.alternative<>'' AND sr.face_id IS NULL AND ar.face_id IS NULL`
  return {
    prefix, source, columns: Prisma.sql`${faceFields}, a.gallery_at AS date, a.suggestion, a.alternative`,
    order: Prisma.sql`a.gallery_at DESC, a.file_id, a.profile_id, a.slot, a.id`,
  }
}

function queueQuery(options: ReadScope & { view: Queue }) {
  if (options.view === 'review') return reviewQuery(options)
  return {
    prefix: Prisma.empty, columns: faceColumns(), order: observationOrder,
    source: Prisma.sql`${fromObservations}
      WHERE ${observationScope(options)} AND (a.cluster_id IS NULL OR a.cluster_id='')`,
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
    WHERE ${observationScope(options)} AND ${albumTarget(options.album)}`
}

async function albumPage(tx: Tx, options: ReadScope & Page & { album: Album }) {
  const person = await albumCard(tx, options)
  if (person === undefined) throw missing()
  const rows = options.offset >= person.photoCount ? [] : await tx.$queryRaw<FaceRow[]>`
    WITH page_files AS (
      SELECT DISTINCT a.file_id, f.gallery_at ${albumScope(options)}
      ORDER BY f.gallery_at DESC, a.file_id LIMIT ${options.limit} OFFSET ${options.offset}
    )
    SELECT ${faceColumns()} ${fromObservations} ${observationCluster}
    JOIN page_files pf ON pf.file_id=a.file_id
    WHERE ${observationScope(options)} AND ${albumTarget(options.album)}
    ORDER BY ${observationOrder}`
  return { person, total: person.photoCount, rows }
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
    ...face, confirmed: Boolean(face.confirmed), skipped: Boolean(face.skipped),
    suggestion: visibleChoice({ choices, id: suggestion, profileId: face.profileId }),
    alternative: visibleChoice({ choices, id: alternative, profileId: face.profileId }),
  }))
}

export async function facePage(tx: Tx, options: ReadScope & FaceList) {
  const { view, personId: id } = options
  if (view === 'review' || view === 'unassigned') {
    const { rows, ...page } = await queuePage(tx, { ...options, view })
    return { ...page, items: await hydrateChoices(tx, { ...options, rows }) }
  }
  if (id === undefined) throw missing()
  const { rows, ...page } = await albumPage(tx, { ...options, album: { kind: view === 'identity' ? view : 'cluster', id } })
  return { ...page, items: await hydrateChoices(tx, { ...options, rows }) }
}
