import sharp from 'sharp'
import assert from 'node:assert/strict'
import { gatherAvailable } from '../../src/modules/ai/people/grouping-deferral.js'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  type Dispatch,
  type DispatchOptions,
  externalMergeProposal,
  externalThumbnail,
  GroupingDispatchError,
  samePairing,
} from '../../src/modules/ai/people-remote.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'

const OWNER = '11111111-1111-4111-8111-111111111111'
const LEFT = '22222222-2222-4222-8222-222222222222'
const RIGHT = '33333333-3333-4333-8333-333333333333'

function person(id: string): Person {
  return { id, name: null, hidden: false, coverId: null }
}

function member(index: number, personId: string | null): Face {
  const id = index.toString(16).padStart(64, '0')
  return {
    id, fileId: `file-${index}`, jobId: `job-${index}`, slot: 0, space: 'test', personId,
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
    vectors: new Map(faces.map((face) => [face.id, [1, 0]] as [string, number[]])),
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
  let staged: unknown
  const fake = recordingDispatch(async ({ input, outputDir }) => {
    staged = JSON.parse(await readFile(input, 'utf8'))
    await writeFile(join(outputDir, 'proposal.json'), JSON.stringify({ personId: LEFT, sourceId: RIGHT }))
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
  const projected = staged as { book: { people: Record<string, { name: string | null }> } }
  assert.ok(Object.values(projected.book.people).every((person) => person.name === null))
  assert.deepEqual(staged, {
    book: {
      people: Object.fromEntries(Object.entries(book.people).map(([id, person]) => [id, {
        id, name: null, hidden: person.hidden, coverId: null,
      }])),
      faces: book.faces,
    },
    input: { target: RIGHT, vectors: [...vectors.entries()], complete: true, active: [...active] },
  })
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
  const fake = recordingDispatch(async ({ outputDir }) => {
    await writeFile(join(outputDir, 'proposal.json'), 'null')
    return { file: 'proposal.json' }
  })
  assert.deepEqual(await externalMergeProposal({
    userId: OWNER, book,
    input: { target: RIGHT, vectors, active, complete: true },
    signal: new AbortController().signal, dispatch: fake.dispatch,
  }), { pairing: null })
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
