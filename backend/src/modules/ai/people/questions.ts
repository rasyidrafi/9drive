import { digest, type Inventory, type Tx } from '../people-repository.js'
import type { Merge } from './action-book.js'
import { getPerson } from './match-evidence.js'
import type { views } from './views.js'

function evidenceKey({ book, active }: Inventory, { personId, sourceId }: Merge) {
  const decisions = Object.values(book.faces)
    .filter(face => active.has(face.id) && (face.personId === personId || face.personId === sourceId ||
      face.rejected.includes(personId) || face.rejected.includes(sourceId)))
    .map(face => [face.id, face.personId, face.confirmed, face.core, face.rejected])
  return digest([getPerson(book.people, personId), getPerson(book.people, sourceId), decisions])
}

export async function askAboutNames(tx: Tx, { userId, data, proposal }: {
  userId: string; data: Inventory; proposal: Merge
}) {
  const pair = { userId, firstId: proposal.personId, secondId: proposal.sourceId }
  const evidence = evidenceKey(data, proposal)
  const where = { userId_firstId_secondId: pair }
  if ((await tx.aiPeopleQuestion.findUnique({ where }))?.evidence === evidence) return false
  await tx.aiPeopleQuestion.upsert({ where, create: { ...pair, evidence }, update: { evidence } })
  return true
}

export async function mergeQuestions(tx: Tx, { userId, data, people }: {
  userId: string; data: Inventory; people: ReturnType<typeof views>['people']
}) {
  const visible = new Map(people.filter(person => !person.hidden).map(person => [person.id, person]))
  const rows = await tx.aiPeopleQuestion.findMany({ where: { userId }, orderBy: { firstId: 'asc' } })
  return rows.flatMap(({ firstId, secondId, evidence }) => {
    const first = visible.get(firstId)
    const second = visible.get(secondId)
    if (!first || !second || first.name === second.name) return []
    if (evidence !== evidenceKey(data, { personId: firstId, sourceId: secondId })) return []
    return [{ first, second }]
  })
}
