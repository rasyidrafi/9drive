import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { withPeoplePolicy } from '../../src/modules/ai/people/policy.js'
import { execute } from '../../src/modules/ai/people-remote-engine.js'
import { processProcessingJob, type ProcessingWorkerClientLike } from '../../src/modules/processing-worker/runner.js'
import { linkage, parseLinkage, type Join } from '../../src/modules/ai/people/linkage.js'
import { applyLinkage, linkagePlan, linkageWork } from '../../src/modules/ai/people/linkage-book.js'
import { representatives } from '../../src/modules/ai/people/representatives.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { faceProfileId, faceVector } from './face-fixture.js'

process.env.FRONTEND_URL = 'http://localhost:3000'
process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/people_linkage_test'
process.env.JWT_ACCESS_SECRET = 'a'.repeat(64)
process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64)
const { externalLinkage, GroupingDispatchError } = await import('../../src/modules/ai/people-remote.js')
beforeAll(loadProfileCatalog)
const signal = new AbortController().signal
function sample(angles: number[], edit?: (book: Book) => void) {
  const faces: Face[] = angles.map((_, index) => ({ id: `row${index}`, fileId: `file${index}`, resultId: `result${index}`,
    frames: [0], slot: 0, space: faceProfileId, personId: null, confirmed: false, rejected: [], skipped: false, suggestion: null, quality: 0.5 }))
  const book: Book = { people: {}, faces: Object.fromEntries(faces.map(face => [face.id, face])) }
  edit?.(book)
  const vectors = new Map(faces.map((face, index) => {
    const angle = angles[index] * Math.PI / 180
    return [face.id, faceVector(Math.cos(angle), Math.sin(angle))]
  }))
  const plan = withPeoplePolicy(faceProfileId, () => linkagePlan(book, { profileId: faceProfileId, vectors }))
  const { request } = plan
  const apply = (joins: Join[] = linkage(request, signal)) => withPeoplePolicy(faceProfileId, () => applyLinkage(book, { plan, joins }))
  return { request, apply, book }
}

test('threshold is cosine 0.42 and linkage averages every cross-pair, not just the closest member', () => {
  assert.equal(Object.keys(sample([0, 65]).apply().people).length, 1)
  assert.equal(Object.keys(sample([0, 66]).apply().people).length, 0)
  const { apply } = sample([0, 30, 89])
  assert.equal(apply().faces.row2.personId, null)
  assert.throws(() => apply([[0, 1], [0, 2]]))
  assert.throws(() => apply([[0, 1], [1, 2]]))
  const triple = sample([0, 15, 45]).apply()
  assert.equal(Object.values(triple.people)[0].provisional, false)
})

test('co-visible conflicts propagate across merges; one video never seeds an identity', () => {
  const { apply } = sample([0, 1, 2], ({ faces }) => { faces.row2.fileId = faces.row0.fileId })
  assert.throws(() => apply([[0, 1], [0, 2]]))
  const after = apply()
  assert.notEqual(after.faces.row0.personId, after.faces.row2.personId)
  const video = sample([0, 1], ({ faces }) => { faces.row1.fileId = faces.row0.fileId; faces.row1.frames = [1] })
  assert.equal(Object.keys(video.apply().people).length, 0)
})

test('ignored faces cannot seed linkage or create co-visibility constraints', () => {
  const { request, apply } = sample([0, 4, 8], ({ people, faces }) => {
    people.known = { id: 'known', name: null, hidden: false, coverId: null }
    faces.row0.personId = 'known'
    faces.row0.confirmed = true
    faces.row1.personId = 'known'
    faces.row1.ignored = true
    faces.row1.fileId = faces.row2.fileId
  })
  assert.equal(request.nodes.length, 2)
  assert.deepEqual(request.blocked, [])
  const result = apply()
  assert.equal(result.faces.row2.personId, 'known')
  assert.equal(result.faces.row1.ignored, true)
})

test('a linkage plan captured before Ignore cannot apply after its face is ignored', () => {
  const { book, apply } = sample([0, 5, 10])
  book.faces.row1.ignored = true
  assert.throws(() => apply(), /Ignored face in linkage plan/)
})

test('mixed batches link eligible nodes and leave excluded work for the next ordinary pass', () => {
  const { book, apply } = sample([180, 90, 120, 0, 60], ({ people, faces }) => {
    people.rejectedPerson = { id: 'rejectedPerson', name: null, hidden: false, coverId: null }
    faces.row0.rejected = ['rejectedPerson']
    faces.row1.quality = 0.1
    faces.row2.skipped = true
  })
  const work = (ids: string[]) => withPeoplePolicy(faceProfileId, () => linkageWork(book, ids))
  const queued = new Set(Object.keys(book.faces))
  const claims = work([...queued])
  assert.deepEqual(claims, ['row3', 'row4'])
  const result = apply()
  assert.ok(result.faces.row3.personId !== null)
  assert.equal(result.faces.row3.personId, result.faces.row4.personId)
  for (const id of claims ?? []) queued.delete(id)
  assert.deepEqual([...queued].sort(), ['row0', 'row1', 'row2'])
  assert.equal(work([...queued]), undefined)
})

test('ignored faces do not poison representative space checks or provide evidence', () => {
  const positive: Face = { id: 'positive', fileId: 'file-positive', resultId: 'result-positive', slot: 0,
    space: faceProfileId, personId: 'known', confirmed: true, rejected: [], suggestion: null, skipped: false }
  const ignored: Face = { ...positive, id: 'ignored', space: 'different-profile', personId: null,
    confirmed: false, ignored: true, rejected: ['known'] }
  const result = withPeoplePolicy(faceProfileId, () => representatives([positive, ignored], 'known'))
  assert.deepEqual(result, { positive: [positive], negative: [] })
})

test('preserve corrections and never bridge two existing albums', () => {
  const { apply } = sample([0, 5, 6, 1, 2, 3], ({ people, faces }) => {
    for (const face of [faces.row0, faces.row1]) {
      face.confirmed = true
      face.personId = face.id
      people[face.id] = { id: face.id, name: null, hidden: false, coverId: null }
    }
    faces.row3.skipped = true
    faces.row4.rejected = ['row0']
    faces.row5.quality = 0.1
  })
  assert.throws(() => apply([[0, 1]]))
  const { faces } = apply()
  assert.equal(faces.row0.personId, 'row0')
  assert.equal(faces.row1.personId, 'row1')
  assert.equal(faces.row2.personId, 'row1')
  for (const face of [faces.row3, faces.row4, faces.row5]) assert.equal(face.personId, null)
})

test('external worker round trip is anonymous and rejects stale replies and malformed evidence', async () => {
  const { request, apply } = sample([0, 10, 15])
  const userId = 'owner'
  const joins = await externalLinkage({ userId, signal, dispatch: async options => {
    assert.doesNotMatch(JSON.stringify(options.params), /file0|row0|result0|owner/)
    assert.equal('input' in options, false)
    assert.equal(options.outputDir, undefined)
    return await execute({ ...options, input: '', outputDir: '' })
  } }, request)
  assert.equal(Object.keys(apply(joins).people).length, 1)
  await assert.rejects(externalLinkage({ userId, signal, dispatch: async () => {
    return { scope: { ...request.scope, snapshot: crypto.randomUUID() }, joins }
  } }, request), GroupingDispatchError)
  assert.throws(() => parseLinkage({ ...request, blocked: [[0, 4]] }))
  assert.throws(() => parseLinkage({ ...request, nodes: [{ fixed: false, vectors: [[1]] }] }))
})

test('grouping runs through worker without downloading or uploading files', async () => {
  const { request, apply } = sample([0, 10, 15])
  const joins = await externalLinkage({ userId: 'owner', signal, dispatch: async options => {
    let result: Record<string, unknown> | undefined
    let failed = false
    const client: ProcessingWorkerClientLike = {
      heartbeat: async () => {}, claim: async () => null, renew: async () => {},
      downloadInput: async () => { throw new Error('unexpected download') },
      uploadOutput: async () => { throw new Error('unexpected upload') },
      complete: async (_job, reply) => { result = reply.result },
      fail: async () => { failed = true },
    }
    await processProcessingJob(client, { signal, job: {
      id: crypto.randomUUID(), task: 'people.grouping', leaseToken: 'token',
      params: options.params, inputBytes: String(Buffer.byteLength(JSON.stringify(options.params))),
    }, options: { engines: { 'people.grouping': execute }, acquireSlot: async () => async () => {} } })
    assert.equal(failed, false)
    assert.ok(result)
    return result
  } }, request)
  assert.equal(Object.keys(apply(joins).people).length, 1)
})

test('oversized linkage claims are rejected before dispatch', async () => {
  const { request } = sample([0, 10])
  let called = false
  const oversized = { ...request, padding: 'x'.repeat(67_108_865) }
  await assert.rejects(externalLinkage({ userId: 'owner', signal, dispatch: async () => {
    called = true
    return {}
  } }, oversized), /exceeds limit/)
  assert.equal(called, false)
})

test('incremental attachment upgrades two independent seeds and preserves their album id', () => {
  const { apply } = sample([0, 10, 20], ({ people, faces }) => {
    people.seed = { id: 'seed', provisional: true, name: null, hidden: false, coverId: null }
    for (const face of [faces.row0, faces.row1]) { face.core = true; face.personId = 'seed' }
  })
  const { people, faces } = apply()
  assert.equal(faces.row2.personId, 'seed')
  assert.equal(people.seed.provisional, false)
})

test('ambiguous near misses can be reviewed, not silently assigned', () => {
  const { apply } = sample([-67, 67, 0], ({ people, faces }) => {
    for (const face of [faces.row0, faces.row1]) {
      face.confirmed = true
      face.personId = face.id
      people[face.id] = { id: face.id, name: null, hidden: false, coverId: null }
    }
  })
  const { row2 } = apply().faces
  assert.equal(row2.personId, null)
  assert.deepEqual([row2.suggestion, row2.alternative].sort(), ['row0', 'row1'])
})

test('each merge matches brute force average linkage over the original members', () => {
  const { request } = sample(Array.from({ length: 44 }, (_, index) => (index * 137.508) % 360))
  const labels = request.nodes.map((_, index) => index)
  const scores = request.nodes.map(node => request.nodes.map(other => node.vectors[0].reduce((sum, value, pos) => sum + value * other.vectors[0][pos], 0)))
  function best() {
    const totals = new Map<string, number[]>()
    for (const [i, left] of labels.entries()) for (const [j, right] of labels.entries()) {
      if (left >= right) continue
      const key = `${left},${right}`
      const row = totals.get(key) ?? []
      row.push(scores[i][j])
      totals.set(key, row)
    }
    return [...totals].map(([key, values]) => ({ key, value: values.reduce((sum, v) => sum + v, 0) / values.length }))
      .sort((a, b) => b.value - a.value)
  }
  for (const [left, right] of linkage(request, signal)) {
    const ranked = best()
    assert.ok(Math.abs(ranked[0].value - (ranked.find(row => row.key === `${left},${right}`)?.value ?? -2)) < 1e-9)
    labels.forEach((value, pos) => { if (value === right) labels[pos] = left })
  }
  assert.ok((best().at(0)?.value ?? -1) < 0.42)
})
