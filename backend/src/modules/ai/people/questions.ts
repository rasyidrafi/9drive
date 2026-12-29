import { digest, type Inventory, type Tx } from '../people-repository.js'
import type { Merge } from './action-book.js'
import { getPerson } from './match-evidence.js'
import type { views } from './views.js'

function evidenceKey({ book, active }: Inventory, { personId, sourceId }: Merge) {
  const decisions = Object.values(book.faces)
    .filter(face => !face.ignored && active.has(face.id) && (face.personId === personId || face.personId === sourceId ||
      face.rejected.includes(personId) || face.rejected.includes(sourceId)))
    .map(face => [face.id, face.personId, face.confirmed, face.core, face.rejected])
  const clusters = [personId, sourceId].map(id => {
    const cluster = getPerson(book.people, id)
    return cluster ? [id, cluster.identityId ?? null, cluster.hidden, cluster.separated ?? []] : null
  })
  return digest([clusters, decisions])
}

export async function askAboutNames(tx: Tx, { userId, profileId, data, proposal }: {
  userId: string; profileId: string; data: Inventory; proposal: Merge
}) {
  const [firstId, secondId] = [proposal.personId, proposal.sourceId].sort()
  const pair = { userId, profileId, firstId, secondId }
  const evidence = evidenceKey(data, { personId: firstId, sourceId: secondId })
  const where = { userId_profileId_firstId_secondId: pair }
  if ((await tx.aiPeopleQuestion.findUnique({ where }))?.evidence === evidence) return false
  await tx.aiPeopleQuestion.upsert({ where, create: { ...pair, evidence }, update: { evidence } })
  return true
}

export async function mergeQuestions(tx: Tx, { userId, profileId, data, people }: {
  userId: string; profileId: string; data: Inventory; people: ReturnType<typeof views>['people']
}) {
  const visible = new Map(people.filter(person => !person.hidden).map(person => [person.id, person]))
  const rows = await tx.aiPeopleQuestion.findMany({ where: { userId, profileId }, orderBy: { firstId: 'asc' } })
  return rows.flatMap(({ firstId, secondId, evidence }) => {
    const first = visible.get(firstId)
    const second = visible.get(secondId)
    if (!first || !second || first.identityId === second.identityId) return []
    if (evidence !== evidenceKey(data, { personId: firstId, sourceId: secondId })) return []
    return [{ first, second }]
  })
}
