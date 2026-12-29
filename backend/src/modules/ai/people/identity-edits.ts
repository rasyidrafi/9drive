import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  conflict, inventory, missing, save, saveDormantRejections, type DormantRejectionChange, type Inventory, type Tx,
} from '../people-repository.js'
import { ActionError, applyAction } from './actions.js'
import type { PeopleConfig } from './config.js'
import { undoOperation } from './history.js'
import { clearDispositionQuestions } from './face-disposition.js'
import { lockDispositionTargets } from './disposition-lock.js'
import { assertCompatibleIdentity, assertNoHiddenReveal, changeLink, type Identity, type IdentityChange } from './identity.js'
import type { PeopleAction } from './identity-contract.js'
import { getFace, getPerson } from './match-evidence.js'
import { latest, recordOperation } from './operations.js'
import { liveIdentityCover } from './read.js'
import { readFace } from './storage-rows.js'
import type { Book, Face, Person } from './types.js'
import { parseOperation } from './undo-entry.js'
import { removePending, scheduleDisposition, scheduleEdit } from './work.js'

type Scope = { userId: string; profileId: string }
type Context = Scope & { config: PeopleConfig }
type Edit = Exclude<PeopleAction, { type: 'undo' }>
type DispositionEdit = Extract<Edit, { type: 'ignore' | 'restore' | 'unassign' | 'resume' }>
type QueuedEdit = Extract<Edit, { type: 'create' | 'confirm' | 'reject' | 'move' | 'split' | 'merge' | 'separate' }>
type Link = Extract<Edit, { type: 'link' }>
type LocalEdit = Exclude<Edit, { clusterId: string }>
type TargetEdit = Extract<LocalEdit, { personId: string }>
type Plan = { after: Book; identities: IdentityChange[]; dormantRejections?: DormantRejectionChange[] }

function references(action: Edit) {
  const clusters = 'clusterId' in action ? [action.clusterId] : 'personId' in action ? [action.personId] : []
  if ('sourceId' in action) clusters.push(action.sourceId)
  const faces = 'ids' in action ? action.ids : action.type === 'cover' && action.faceId !== null ? [action.faceId] : []
  return { clusters: [...new Set(clusters)], faces: [...new Set(faces)] }
}

async function editScope(tx: Tx, { userId, action }: { userId: string; action: Edit }) {
  const { clusters, faces } = references(action)
  const [local, observations] = await Promise.all([
    tx.aiCluster.findMany({ where: { userId, id: { in: clusters } }, select: { profileId: true } }),
    tx.aiPeopleFace.findMany({ where: { userId, id: { in: faces } }, select: { profileId: true } }),
  ])
  if (local.length !== clusters.length || observations.length !== faces.length) throw missing()
  const ids = new Set([...local, ...observations].map(row => row.profileId))
  const profileId = ids.values().next().value
  if (ids.size !== 1 || profileId === undefined) throw new ActionError('Edit must stay within one People profile.')
  return profileId
}

function assertLiveTargets(data: Inventory, action: Edit) {
  const refs = references(action)
  if (action.type === 'restore') {
    if (refs.clusters.length || refs.faces.some(id => !data.ignored?.has(id))) throw missing()
    return
  }
  const liveClusters = new Set(Object.values(data.book.faces).filter(face => data.active.has(face.id)).map(face => face.personId))
  if (refs.clusters.some(id => !liveClusters.has(id)) || refs.faces.some(id => !data.active.has(id))) throw missing()
}

function identityRow(tx: Tx, { userId, id }: { userId: string; id: string }) {
  return tx.peopleIdentity.findFirst({ where: { userId, id }, select: { id: true, name: true, hidden: true, coverId: true } })
}

async function fullLocalDecisions(tx: Tx, scope: Scope) {
  const rows = await tx.aiPeopleFace.findMany({ where: scope, include: {
    rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } },
  } })
  return Object.fromEntries(rows.map(row => [row.id, readFace(row)]))
}

async function linkTarget(tx: Tx, { userId, identityId }: { userId: string; identityId: string }) {
  const identity = await identityRow(tx, { userId, id: identityId })
  if (identity === null) throw missing()
  return identity
}

async function linkedBook(tx: Tx, { scope, book, clusterId, identity }: {
  scope: Scope; book: Book; clusterId: string; identity: Identity
}) {
  const decisions = { ...book, faces: await fullLocalDecisions(tx, scope) }
  const after = changeLink(decisions, { clusterId, identity })
  return { ...after, faces: book.faces }
}

async function planLink(tx: Tx, { scope, data, action }: { scope: Scope; data: Inventory; action: Extract<Edit, { clusterId: string }> }) {
  const { book } = data
  if (action.type === 'unlink') {
    const after = changeLink(book, { clusterId: action.clusterId, identity: null, revealHidden: action.revealHidden })
    return { after, identities: [] }
  }
  const identity = await linkTarget(tx, { userId: scope.userId, identityId: action.identityId })
  const after = await linkedBook(tx, { scope, book, clusterId: action.clusterId, identity })
  return { after, identities: [] }
}

export async function inspectLink(tx: Tx, { userId, config, action }: { userId: string; config: PeopleConfig; action: Link }) {
  const { clusterId } = action
  const profileId = await editScope(tx, { userId, action })
  const scope = { userId, profileId }
  const data = await inventory(tx, { ...scope, config })
  assertLiveTargets(data, action)
  const identity = await linkTarget(tx, { userId, identityId: action.identityId })
  const cluster = getPerson(data.book.people, clusterId)
  if (cluster === undefined || cluster.hidden || identity.hidden) throw missing()
  const target = { clusterId, identityId: identity.id }
  try { await linkedBook(tx, { scope, book: data.book, clusterId, identity }) }
  catch (error) {
    if (error instanceof ActionError) return { ...target, conflict: true }
    throw error
  }
  return { ...target, conflict: false }
}

function assertSeparateIdentity(after: Book, action: Extract<TargetEdit, { type: 'separate' }>) {
  const { identityId } = after.people[action.personId]
  if (identityId != null && identityId === after.people[action.sourceId].identityId)
    throw new ActionError('Unlink one of the clusters before keeping them separate.')
}

function assertTargetCompatibility(after: Book, action: TargetEdit) {
  switch (action.type) {
    case 'merge': case 'move': case 'confirm': case 'reject':
      assertCompatibleIdentity(after, after.people[action.personId])
      break
    case 'separate':
      assertSeparateIdentity(after, action)
      break
    case 'rename': case 'hide': case 'cover':
      break
  }
}

function identityEditTarget(action: TargetEdit, after: Book) {
  switch (action.type) {
    case 'rename': case 'hide': case 'cover':
      return getPerson(after.people, action.personId)
    case 'merge': case 'move': case 'confirm': case 'reject': case 'separate':
      return undefined
  }
}

function identityEditCluster(action: LocalEdit, { book, after }: { book: Book; after: Book }) {
  if ('personId' in action) return identityEditTarget(action, after)
  switch (action.type) {
    case 'create':
      return action.name === undefined ? undefined : Object.values(after.people).find(person => !Object.hasOwn(book.people, person.id))
    case 'skip': case 'split': case 'ignore': case 'restore': case 'unassign': case 'resume':
      return undefined
  }
}

function clearsEmptyIdentity(action: LocalEdit) {
  return (action.type === 'hide' && !action.hidden) || (action.type === 'cover' && action.faceId === null)
}

async function identityPatch(tx: Tx, { userId, cluster, action }: { userId: string; cluster: Person; action: LocalEdit }) {
  const current = cluster.identityId ?? null
  if (current === null && clearsEmptyIdentity(action)) return []
  const before = current === null ? null : await identityRow(tx, { userId, id: current })
  if (current !== null && before === null) throw conflict()
  cluster.identityId ??= randomUUID()
  const after = { id: cluster.identityId, name: cluster.name, hidden: cluster.hidden, coverId: cluster.coverId }
  return isDeepStrictEqual(before, after) ? [] : [{ before, after }]
}

async function planLocal(tx: Tx, { scope, data, action }: { scope: Scope; data: Inventory; action: LocalEdit }): Promise<Plan> {
  const { book, active } = data
  const after = applyAction(book, { active, ignored: data.ignored ?? new Set(), action })
  assertNoHiddenReveal({ before: book, after, allowDetach: action.type === 'ignore' || action.type === 'unassign' })
  if ('personId' in action) assertTargetCompatibility(after, action)
  const cluster = identityEditCluster(action, { book, after })
  const identities = cluster === undefined ? [] : await identityPatch(tx, { userId: scope.userId, cluster, action })
  return { after, identities }
}

function changedLinks(before: Book, after: Book) {
  const ids = new Set([...Object.keys(before.people), ...Object.keys(after.people)])
  return [...ids].flatMap(id => {
    const from = getPerson(before.people, id)?.identityId ?? null
    const to = getPerson(after.people, id)?.identityId ?? null
    return from === to ? [] : [from, to]
  })
}

function linkedIdentity(book: Book, clusterId: string | null) {
  return clusterId === null ? null : getPerson(book.people, clusterId)?.identityId ?? null
}

function changedMemberships(before: Book, after: Book) {
  return Object.values(before.faces).flatMap(face => {
    const next = getFace(after.faces, face.id)
    if (next === undefined || next.personId === face.personId) return []
    return [linkedIdentity(before, face.personId), linkedIdentity(after, next.personId)]
  })
}

function changedIdentities(before: Book, { after, identities }: Plan) {
  const ids = [...changedLinks(before, after), ...changedMemberships(before, after),
    ...identities.map(change => change.before?.id ?? change.after?.id)]
  return [...new Set(ids.filter(id => id != null))]
}

async function profileRefs(tx: Tx, { userId, ids }: { userId: string; ids: string[] }) {
  if (!ids.length) return []
  const rows = await tx.aiCluster.findMany({ where: { userId, identityId: { in: ids } }, distinct: ['profileId'], select: { profileId: true } })
  return rows.map(row => row.profileId)
}

async function writeLinks(tx: Tx, { scope, before, after }: { scope: Scope; before: Book; after: Book }) {
  for (const cluster of Object.values(after.people)) {
    const identityId = cluster.identityId ?? null
    if (identityId === (getPerson(before.people, cluster.id)?.identityId ?? null)) continue
    await tx.aiCluster.update({ where: { ...scope, id: cluster.id }, data: { identityId } })
  }
}

function undoConflict(message: string): never {
  throw new ActionError(`Cannot undo: ${message}`)
}

function dormantRejectionIds(operation: NonNullable<ReturnType<typeof parseOperation>>) {
  const ids = new Set(operation.merge?.dormantRejections)
  const appliedFaces = new Map(Object.entries(operation.after.faces))
  for (const [id, before] of Object.entries(operation.before.faces)) {
    const after = appliedFaces.get(id)
    if (before.ignored === true && after !== undefined && after.ignored === true &&
      !isDeepStrictEqual(before.rejected, after.rejected)) ids.add(id)
  }
  return [...ids]
}

function projectUndoFaces(original: Book, restored: Book): Book {
  const restoredFaces = new Map(Object.entries(restored.faces))
  const faces = new Map<string, Face>()
  for (const id of Object.keys(original.faces)) {
    const face = restoredFaces.get(id)
    if (face !== undefined) faces.set(id, face)
  }
  return { people: restored.people, faces: Object.fromEntries(faces) }
}

function changedDormantRejections(before: ReadonlyMap<string, Face>, restored: Book): DormantRejectionChange[] {
  const restoredFaces = new Map(Object.entries(restored.faces))
  return [...before.values()].flatMap(face => {
    const next = restoredFaces.get(face.id)
    return next !== undefined && !isDeepStrictEqual(face.rejected, next.rejected) ? [{ before: face, after: next }] : []
  })
}

async function undoBook(tx: Tx, { scope, data, operation, entry }: {
  scope: Scope
  data: Inventory
  operation: NonNullable<ReturnType<typeof parseOperation>>
  entry: unknown
}): Promise<{ after: Book; dormantRejections: DormantRejectionChange[] }> {
  const missingIds = dormantRejectionIds(operation).filter(id => !Object.hasOwn(data.book.faces, id))
  const localRows: Record<string, Face> = missingIds.length > 0 ? await fullLocalDecisions(tx, scope) : {}
  const local = new Map(Object.entries(localRows))
  const dormantFaces = new Map<string, Face>()
  for (const id of missingIds) {
    const face = local.get(id)
    if (face !== undefined) dormantFaces.set(id, face)
  }
  const book = dormantFaces.size > 0
    ? { ...data.book, faces: { ...data.book.faces, ...Object.fromEntries(dormantFaces) } }
    : data.book
  const restored = undoOperation(book, { active: data.active, entry })
  const after = dormantFaces.size > 0 ? projectUndoFaces(data.book, restored) : restored
  const dormantRejections = changedDormantRejections(dormantFaces, restored)
  return { after, dormantRejections }
}

async function writeIdentityMetadata(tx: Tx, { userId, before, after }: IdentityChange & { userId: string }) {
  if (after === null) return
  if (before === null) await tx.peopleIdentity.create({ data: { userId, ...after, coverId: null } })
  else await tx.peopleIdentity.update({ where: { userId, id: before.id }, data: { name: after.name, hidden: after.hidden } })
}

async function finalizeIdentity(tx: Tx, { userId, before, after, undo }: IdentityChange & { userId: string; undo: boolean }) {
  if (after === null) {
    if (before === null) return
    if (await tx.aiCluster.count({ where: { userId, identityId: before.id } })) undoConflict('other clusters still use the identity.')
    await tx.peopleIdentity.delete({ where: { userId, id: before.id } })
    return
  }
  if (undo && after.coverId !== null && !await liveIdentityCover(tx, { userId, identityId: after.id, faceId: after.coverId }))
    undoConflict('the original cover is no longer available.')
  await tx.peopleIdentity.update({ where: { userId, id: after.id }, data: { coverId: after.coverId } })
}

async function commitPlan(tx: Tx, { scope, data, plan, undo }: { scope: Scope; data: Inventory; plan: Plan; undo: boolean }) {
  const { userId } = scope
  for (const change of plan.identities) await writeIdentityMetadata(tx, { userId, ...change })
  const delta = await save(tx, { ...scope, before: data.book, after: plan.after })
  if (plan.dormantRejections !== undefined && plan.dormantRejections.length > 0)
    await saveDormantRejections(tx, { ...scope, changes: plan.dormantRejections })
  await writeLinks(tx, { scope, before: data.book, after: plan.after })
  for (const change of plan.identities) await finalizeIdentity(tx, { userId, ...change, undo })
  return delta
}

async function repairCovers(tx: Tx, { userId, ids, changes }: { userId: string; ids: string[]; changes: IdentityChange[] }) {
  for (const id of ids) {
    const row = await identityRow(tx, { userId, id })
    if (row?.coverId == null || await liveIdentityCover(tx, { userId, identityId: id, faceId: row.coverId })) continue
    const after = { ...row, coverId: null }
    const change = changes.find(change => change.after?.id === id)
    if (change) change.after = after
    else changes.push({ before: row, after })
    await tx.peopleIdentity.update({ where: { userId, id }, data: { coverId: null } })
  }
}

async function assertUndoLinks(tx: Tx, { scope, before, after }: { scope: Scope; before: Book; after: Book }) {
  const restored = Object.values(after.people).filter(cluster => cluster.identityId != null &&
    cluster.identityId !== getPerson(before.people, cluster.id)?.identityId)
  if (!restored.length) return
  const decisions = { ...after, faces: { ...await fullLocalDecisions(tx, scope), ...after.faces } }
  for (const cluster of restored) assertCompatibleIdentity(decisions, cluster)
}

async function invertIdentityChanges(tx: Tx, { userId, changes }: { userId: string; changes: IdentityChange[] }) {
  const identities: IdentityChange[] = []
  for (const { before, after } of changes) {
    if (after === null || before !== null && before.id !== after.id) undoConflict('the operation record is invalid.')
    if (!isDeepStrictEqual(await identityRow(tx, { userId, id: after.id }), after)) undoConflict('the identity changed.')
    identities.push({ before: after, after: before })
  }
  return identities
}

function assertOriginalClustersLive(data: Inventory, operation: NonNullable<ReturnType<typeof parseOperation>>) {
  if (Object.keys(operation.before.faces).length) return
  const live = new Set(Object.values(data.book.faces).filter(face => data.active.has(face.id)).map(face => face.personId))
  if (Object.keys(operation.before.people).some(id => !live.has(id))) undoConflict('the original cluster is no longer available.')
}

export async function undoPlan(tx: Tx, { userId, config, entry }: { userId: string; config: PeopleConfig; entry: unknown }) {
  const operation = parseOperation(entry)
  if (operation?.profileId === undefined) undoConflict('the operation record is invalid.')
  const scope = { userId, profileId: operation.profileId }
  const data = await inventory(tx, { ...scope, config })
  const { after, dormantRejections } = await undoBook(tx, { scope, data, operation, entry })
  if (operation.merge === undefined) await assertUndoLinks(tx, { scope, before: data.book, after })
  const identities = await invertIdentityChanges(tx, { userId, changes: operation.identities ?? [] })
  if (operation.merge === undefined) assertOriginalClustersLive(data, operation)
  return { scope, data, plan: { after, identities, dormantRejections } }
}

function affectedFaces(next: Book, delta: Awaited<ReturnType<typeof save>>) {
  const affected = new Set(Object.keys(delta.faces))
  for (const face of Object.values(next.faces)) {
    if (face.personId !== null && Object.hasOwn(delta.people, face.personId) && (face.confirmed || face.core)) affected.add(face.id)
  }
  return affected
}

async function planEdit(tx: Tx, { scope, data, action }: { scope: Scope; data: Inventory; action: Edit }): Promise<Plan> {
  if (action.type === 'merge') data.book = { ...data.book, faces: await fullLocalDecisions(tx, scope) }
  return await ('clusterId' in action ? planLink(tx, { scope, data, action }) : planLocal(tx, { scope, data, action }))
}

function dispositionIds(action: Edit) {
  return isDispositionEdit(action) ? action.ids : null
}

function isDispositionEdit(action: Edit): action is DispositionEdit {
  return action.type === 'ignore' || action.type === 'restore' || action.type === 'unassign' || action.type === 'resume'
}

const queuedEditTypes = new Set(['create', 'confirm', 'reject', 'move', 'split', 'merge', 'separate'])

function isQueuedEdit(action: Edit): action is QueuedEdit {
  return queuedEditTypes.has(action.type)
}

function dispositionPeople(data: Inventory, action: Edit) {
  if (action.type !== 'ignore' && action.type !== 'unassign') return []
  const ids = new Set<string>()
  for (const id of action.ids) {
    const face = getFace(data.book.faces, id)
    if (face && face.personId !== null) ids.add(face.personId)
  }
  return [...ids]
}

async function scheduleAfterEdit(tx: Tx, { scope, action, revision, data, plan, delta }: {
  scope: Scope; action: Edit; revision: number; data: Inventory; plan: Plan; delta: Awaited<ReturnType<typeof save>>
}) {
  if (isDispositionEdit(action)) {
    const { ids } = action
    await removePending(tx, { ...scope, ids })
    if (action.type !== 'ignore')
      await scheduleDisposition(tx, { ...scope, revision, ids })
    return
  }
  if (isQueuedEdit(action))
    await scheduleEdit(tx, { ...scope, revision, active: data.indexed, ids: affectedFaces(plan.after, delta) })
}

async function finishEdit(tx: Tx, { scope, data, plan, action, revision, ids, delta, profiles }: {
  scope: Scope; data: Inventory; plan: Plan; action: Edit; revision: number; ids: string[]
  delta: Awaited<ReturnType<typeof save>>; profiles: string[]
}) {
  const { userId } = scope
  await repairCovers(tx, { userId, ids, changes: plan.identities })
  await clearDispositionQuestions(tx, { ...scope, personIds: dispositionPeople(data, action) })
  await recordOperation(tx, { ...scope, revision, kind: action.type, before: data.book, after: plan.after,
    active: data.active, identities: plan.identities, profileIds: [...profiles, ...await profileRefs(tx, { userId, ids })],
    ...(action.type === 'merge' && { merge: action }) })
  await scheduleAfterEdit(tx, { scope, action, revision, data, plan, delta })
}

async function applyEdit(tx: Tx, { scope, config, action, revision }: { scope: Scope; config: PeopleConfig; action: Edit; revision: number }) {
  const { userId } = scope
  const faceIds = dispositionIds(action)
  if (faceIds !== null) await lockDispositionTargets(tx, { ...scope, ids: faceIds })
  const data = await inventory(tx, { ...scope, config })
  assertLiveTargets(data, action)
  const plan = await planEdit(tx, { scope, data, action })
  const ids = changedIdentities(data.book, plan)
  const profiles = await profileRefs(tx, { userId, ids })
  const delta = await commitPlan(tx, { scope, data, plan, undo: false })
  await finishEdit(tx, { scope, data, plan, action, revision, ids, delta, profiles })
}

export async function editPeople(tx: Tx, { userId, config, action, revision }: Omit<Context, 'profileId'> & { action: PeopleAction; revision: number }) {
  if (action.type !== 'undo') {
    const profileId = await editScope(tx, { userId, action })
    return await applyEdit(tx, { scope: { userId, profileId }, config, action, revision })
  }
  const operation = await latest(tx, userId)
  if (!operation) throw conflict()
  const { scope, data, plan } = await undoPlan(tx, { userId, config, entry: operation.entry })
  const delta = await commitPlan(tx, { scope, data, plan, undo: true })
  await tx.aiPeopleOperation.delete({ where: { userId, id: operation.id } })
  await scheduleEdit(tx, { ...scope, revision, active: data.indexed, ids: affectedFaces(plan.after, delta) })
}
