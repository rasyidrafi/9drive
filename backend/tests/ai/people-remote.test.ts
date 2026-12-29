import { beforeAll, test } from 'bun:test'
import sharp from 'sharp'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Dispatch, DispatchOptions } from '../../src/modules/ai/people-remote.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { groupingContract, parseGroupingRequest, type GroupingRequest } from '../../src/modules/ai/people-remote-contract.js'
import { execute as executePeopleTask } from '../../src/modules/ai/people-remote-engine.js'
import { faceProfileId, faceVector } from './face-fixture.js'

process.env.FRONTEND_URL = 'http://localhost:3000'
process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/people_remote_test'
process.env.JWT_ACCESS_SECRET = 'a'.repeat(64)
process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64)
const { externalMergeProposal, externalThumbnail, GroupingDispatchError, samePairing } =
  await import('../../src/modules/ai/people-remote.js')
const { gatherAvailable } = await import('../../src/modules/ai/people/grouping-deferral.js')

beforeAll(loadProfileCatalog)

const OWNER = '11111111-1111-4111-8111-111111111111'
const LEFT = '22222222-2222-4222-8222-222222222222'
const RIGHT = '33333333-3333-4333-8333-333333333333'

function person(id: string): Person {
  return { id, name: 'private-name', identityId: 'private-identity', hidden: false, coverId: 'private-cover' }
}

function member(index: number, personId: string | null): Face {
  const id = index.toString(16).padStart(64, '0')
  return {
    id, fileId: `file-${index}`, resultId: `result-${index}`, slot: 0, space: faceProfileId, personId,
    confirmed: false, core: true, rejected: [], suggestion: null, skipped: false,
  }
}

function album(): { book: Book; active: Set<string>; vectors: Map<string, number[]> } {
  const faces = [member(1, LEFT), member(2, LEFT), member(3, RIGHT), member(4, RIGHT)]
  return {
    book: {
      people: { [LEFT]: person(LEFT), [RIGHT]: person(RIGHT) },
      faces: Object.fromEntries(faces.map((face) => [face.id, face])),
    },
    active: new Set(faces.map((face) => face.id)),
    vectors: new Map(faces.map((face) => [face.id, faceVector(1)] as const)),
  }
}

function recordingDispatch(
  respond: (options: DispatchOptions) => Promise<Record<string, unknown>>,
): { dispatch: Dispatch; calls: DispatchOptions[] } {
  const calls: DispatchOptions[] = []
  return {
    calls,
    dispatch: async (options) => {
      calls.push(options)
      return await respond(options)
    },
  }
}

test('external thumbnail stages the bounded preview and returns the worker crop', async () => {
  const crop = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } }).webp().toBuffer()
  const fake = recordingDispatch(async ({ outputDir }) => {
    await writeFile(join(outputDir, 'thumbnail.webp'), crop)
    return { file: 'thumbnail.webp' }
  })
  const image = await externalThumbnail({
    userId: OWNER, preview: Buffer.from('preview'), box: [0, 0, 0.5, 0.5],
    signal: new AbortController().signal, dispatch: fake.dispatch,
  })
  assert.deepEqual(image, crop)
  const call = fake.calls[0]
  assert.ok(call)
  assert.equal(call.task, 'people.thumbnail')
  assert.deepEqual(call.params, { box: [0, 0, 0.5, 0.5] })
  assert.equal(call.priority, 3)
  await assert.rejects(readFile(call.input))
})

test('thumbnail dispatch failure does not fall back to local rendering', async () => {
  const fake = recordingDispatch(async () => { throw new Error('worker unavailable') })
  await assert.rejects(externalThumbnail({
    userId: OWNER, preview: Buffer.from('preview'), box: [0, 0, 0.5, 0.5],
    signal: new AbortController().signal, dispatch: fake.dispatch,
  }), /worker unavailable/)
})

test('external grouping stages bounded evidence and returns the worker pairing', async () => {
  const { book, active, vectors } = album()
  let staged: GroupingRequest | undefined
  const fake = recordingDispatch(async ({ input, outputDir }) => {
    staged = parseGroupingRequest(JSON.parse(await readFile(input, 'utf8')))
    await writeFile(join(outputDir, 'proposal.json'), JSON.stringify({ scope: staged.scope, pairing: { personId: LEFT, sourceId: RIGHT } }))
    return { file: 'proposal.json' }
  })
  const result = await externalMergeProposal({
    userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch,
  })
  assert.deepEqual(result, { pairing: { personId: LEFT, sourceId: RIGHT } })
  const call = fake.calls[0]
  assert.ok(call)
  assert.equal(call.task, 'people.grouping')
  assert.equal(call.priority, 1)
  assert.ok(staged)
  const { snapshot, ...contract } = staged.scope
  assert.equal(typeof snapshot, 'string')
  assert.deepEqual(contract, groupingContract(faceProfileId))
  assert.deepEqual(staged.book.people, { [LEFT]: { id: LEFT, hidden: false }, [RIGHT]: { id: RIGHT, hidden: false } })
  assert.deepEqual(staged.input, { target: RIGHT, vectors: [...vectors.entries()], complete: true, active: [...active] })
})

test('remote proposals omit manual vector references but retain assigned samples for co-visibility', async () => {
  const { book, active, vectors } = album()
  const confirmed = { ...member(5, RIGHT), confirmed: true, sampleIndex: 0 }
  const rejected = { ...member(6, null), rejected: [LEFT], sampleIndex: 0 }
  for (const face of [confirmed, rejected]) {
    book.faces[face.id] = face
    active.add(face.id)
  }
  const fake = recordingDispatch(async options => {
    const staged = parseGroupingRequest(JSON.parse(await readFile(options.input, 'utf8')))
    assert.ok(Object.hasOwn(staged.book.faces, confirmed.id))
    assert.ok(!staged.input.active.includes(confirmed.id))
    assert.ok(!staged.input.active.includes(rejected.id))
    return await executePeopleTask(options)
  })
  const run = () => externalMergeProposal({ userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch })
  assert.deepEqual(await run(), { pairing: { personId: LEFT, sourceId: RIGHT } })
  confirmed.fileId = 'file-1'
  assert.deepEqual(await run(), { pairing: null })
})

test('ignored assigned and rejected faces are omitted from external grouping payloads', async () => {
  const { book, active, vectors } = album()
  const ignoredAssigned = { ...member(5, LEFT), ignored: true, fileId: 'file-3' }
  const ignoredRejected = { ...member(6, null), ignored: true, rejected: [LEFT] }
  for (const face of [ignoredAssigned, ignoredRejected]) {
    book.faces[face.id] = face
    active.add(face.id)
    vectors.set(face.id, faceVector(1))
  }
  const fake = recordingDispatch(async options => {
    const staged = parseGroupingRequest(JSON.parse(await readFile(options.input, 'utf8')))
    for (const face of [ignoredAssigned, ignoredRejected]) {
      assert.ok(!Object.hasOwn(staged.book.faces, face.id))
      assert.ok(!staged.input.active.includes(face.id))
      assert.ok(!staged.input.vectors.some(([id]) => id === face.id))
    }
    return await executePeopleTask(options)
  })
  const result = await externalMergeProposal({ userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch })
  assert.deepEqual(result, { pairing: { personId: LEFT, sourceId: RIGHT } })
})

test('grouping dispatch failure does not fall back to local computation', async () => {
  const { book, active, vectors } = album()
  const fake = recordingDispatch(async () => { throw new Error('worker unavailable') })
  await assert.rejects(externalMergeProposal({
    userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch,
  }), GroupingDispatchError)
})

test('a worker null proposal is a successful decision', async () => {
  const { book, active, vectors } = album()
  const fake = recordingDispatch(async ({ input, outputDir }) => {
    const { scope } = parseGroupingRequest(JSON.parse(await readFile(input, 'utf8')))
    await writeFile(join(outputDir, 'proposal.json'), JSON.stringify({ scope, pairing: null }))
    return { file: 'proposal.json' }
  })
  assert.deepEqual(await externalMergeProposal({
    userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch,
  }), { pairing: null })
})

test('remote grouping rejects foreign evidence before dispatch', async () => {
  const { book, active, vectors } = album()
  const fake = recordingDispatch(async () => assert.fail('should not dispatch'))
  const args = { userId: OWNER, book, input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch }
  const foreign = member(5, RIGHT)
  await assert.rejects(externalMergeProposal({ ...args, book: { ...book,
    faces: { ...book.faces, [foreign.id]: { ...foreign, space: 'different-model' } } } }), /scoped People evidence/)
  vectors.set(foreign.id, faceVector(1))
  await assert.rejects(externalMergeProposal(args), /scoped People evidence/)
  assert.equal(fake.calls.length, 0)
})

test('remote grouping rejects a stale snapshot, an unrelated pairing, or revoked dispatch', async () => {
  const { book, active, vectors } = album()
  for (const variant of ['snapshot', 'pair', 'revoke']) {
    let allowed = true
    const fake = recordingDispatch(async ({ input, outputDir }) => {
      const { scope } = parseGroupingRequest(JSON.parse(await readFile(input, 'utf8')))
      if (variant === 'snapshot') scope.snapshot = OWNER
      if (variant === 'revoke') allowed = false
      const pairing = { personId: variant === 'pair' ? OWNER : LEFT, sourceId: RIGHT }
      await writeFile(join(outputDir, 'proposal.json'), JSON.stringify({ scope, pairing }))
      return {}
    })
    await assert.rejects(externalMergeProposal({ userId: OWNER, book,
      input: { target: RIGHT, vectors, active, complete: true },
      signal: new AbortController().signal, dispatch: fake.dispatch, check: async () => allowed }), GroupingDispatchError)
  }
})

test('missing and malformed proposals defer only the affected target', async () => {
  const { book, active, vectors } = album()
  for (const content of [undefined, '', '{', JSON.stringify({ personId: LEFT })]) {
    const fake = recordingDispatch(async ({ outputDir }) => {
      if (content !== undefined) await writeFile(join(outputDir, 'proposal.json'), content)
      return { file: 'proposal.json' }
    })
    const result = await gatherAvailable(['assigned', 'unassigned'], async target => {
      if (target === 'assigned') await externalMergeProposal({
        userId: OWNER, book,
        input: { target: RIGHT, vectors, active, complete: true },
        signal: new AbortController().signal, dispatch: fake.dispatch,
      })
      return target
    })
    assert.deepEqual(result.deferred, ['assigned'])
    assert.deepEqual(result.ready, ['unassigned'])
  }
})

test('pairing comparison treats missing decisions as equal', () => {
  assert.ok(samePairing(null, null))
  assert.ok(!samePairing(null, { personId: LEFT, sourceId: RIGHT }))
  assert.ok(samePairing(
    { personId: LEFT, sourceId: RIGHT },
    { personId: LEFT, sourceId: RIGHT },
  ))
  assert.ok(!samePairing(
    { personId: LEFT, sourceId: RIGHT },
    { personId: RIGHT, sourceId: LEFT },
  ))
})
