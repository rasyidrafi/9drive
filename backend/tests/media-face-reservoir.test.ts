import { test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  areFaceDescriptorsSimilar,
  createFaceEventDetector,
  describeFaceFrame,
  isUsableFaceDescriptor,
  type FaceDescriptor,
  type FaceDescriptorSource,
} from '../src/modules/media-frames/face-events.js'
import {
  allocateFaceCandidates,
  createFaceReservoir,
  FaceReservoir,
  FACE_ALLOCATION_WEIGHTS,
  FACE_MAX_COMMITTED_PAIR_ENTRIES,
  orderFaceCandidatesForFallback,
  scoreFaceCandidate,
  type FaceCandidateProposal,
} from '../src/modules/media-frames/face-reservoir.js'

const WIDTH = 96
const HEIGHT = 54
const BACKGROUND: readonly [number, number, number] = [112, 112, 112]

function solidSource(level: number): FaceDescriptorSource {
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4)
  for (let index = 0; index < WIDTH * HEIGHT; index++) {
    const offset = index * 4
    rgba[offset] = level
    rgba[offset + 1] = level
    rgba[offset + 2] = level
    rgba[offset + 3] = 255
  }
  return { rgba, width: WIDTH, height: HEIGHT }
}

function checkerSource({
  colorA,
  colorB,
  phase = 0,
}: {
  colorA: readonly [number, number, number]
  colorB: readonly [number, number, number]
  phase?: number
}): FaceDescriptorSource {
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const even =
        ((Math.floor((x + phase) / 4) + Math.floor((y + phase) / 4)) & 1) === 0
      const color = even ? colorA : colorB
      const offset = (y * WIDTH + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
  return { rgba, width: WIDTH, height: HEIGHT }
}

function tileIndexOf(x: number, y: number): number {
  const column = Math.min(11, Math.floor((x * 12) / WIDTH))
  const row = Math.min(7, Math.floor((y * 8) / HEIGHT))
  return row * 12 + column
}

function panelSource({
  tiles,
  colorA = [210, 210, 210],
  colorB = [240, 240, 240],
  base = BACKGROUND,
}: {
  tiles: readonly number[]
  colorA?: readonly [number, number, number]
  colorB?: readonly [number, number, number]
  base?: readonly [number, number, number]
}): FaceDescriptorSource {
  const wanted = new Set(tiles)
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const tile = tileIndexOf(x, y)
      let color: readonly [number, number, number]
      if (wanted.has(tile)) {
        const even = (x + y) % 2 === 0
        color = even ? colorA : colorB
      } else {
        color = base
      }
      const offset = (y * WIDTH + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
  return { rgba, width: WIDTH, height: HEIGHT }
}

const descriptorCache = new Map<string, FaceDescriptor>()
function solidDescriptor(level: number): FaceDescriptor {
  const key = `solid:${level}`
  const cached = descriptorCache.get(key)
  if (cached) return cached
  const created = describeFaceFrame(solidSource(level))
  descriptorCache.set(key, created)
  return created
}

function checkerDescriptor(phase: number): FaceDescriptor {
  const key = `checker:${phase}`
  const cached = descriptorCache.get(key)
  if (cached) return cached
  const created = describeFaceFrame(
    checkerSource({
      colorA: phase % 2 === 0 ? [30, 60, 140] : [20, 150, 190],
      colorB: phase % 2 === 0 ? [210, 85, 45] : [235, 205, 35],
      phase,
    }),
  )
  descriptorCache.set(key, created)
  return created
}

function proposal({
  id,
  level,
  timestampMs,
  ordinal,
  importance = 0.7,
  quality,
  segmentId = 0,
  stateId = null,
  eventId = null,
  aba = false,
  matchedEventId = null,
  matchedStateId = null,
  matchedTimestampMs = null,
  matchedOrdinal = null,
  interveningEventId = null,
  interveningStateId = null,
  replacesEventId = null,
  descriptor,
}: {
  id: string
  level?: number
  timestampMs: number
  ordinal: number
  importance?: number
  quality?: number
  segmentId?: number
  stateId?: number | null
  eventId?: number | null
  aba?: boolean
  matchedEventId?: number | null
  matchedStateId?: number | null
  matchedTimestampMs?: number | null
  matchedOrdinal?: number | null
  interveningEventId?: number | null
  interveningStateId?: number | null
  replacesEventId?: number | null
  descriptor?: FaceDescriptor
}): FaceCandidateProposal {
  return {
    id,
    descriptor: descriptor ?? solidDescriptor(level ?? 128),
    timestampMs,
    ordinal,
    importance,
    quality,
    segmentId,
    stateId,
    eventId,
    aba,
    matchedEventId,
    matchedStateId,
    matchedTimestampMs,
    matchedOrdinal,
    interveningEventId,
    interveningStateId,
    replacesEventId,
  }
}

test('admission is decided before rendering and failed capture keeps all retained slots', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  const renderCalls: string[] = []
  for (const [index, id] of ['a', 'b', 'c'].entries()) {
    const retained = await reservoir.capture(
      proposal({
        id,
        level: 40 + index * 45,
        timestampMs: index * 100,
        ordinal: index,
        quality: 0.6,
      }),
      () => {
        renderCalls.push(id)
        return `payload-${id}`
      },
    )
    assert.equal(retained?.id, id)
  }
  assert.deepEqual(renderCalls, ['a', 'b', 'c'])
  assert.deepEqual(reservoir.retained.map((candidate) => candidate.id), ['a', 'b', 'c'])

  const duplicateCalls: string[] = []
  const duplicate = await reservoir.capture(
    proposal({
      id: 'duplicate-a',
      level: 40,
      timestampMs: 300,
      ordinal: 3,
      importance: 1,
      quality: 0.6,
    }),
    () => {
      duplicateCalls.push('duplicate-a')
      return 'never'
    },
  )
  assert.equal(duplicate, null)
  assert.deepEqual(duplicateCalls, [])
  assert.equal(reservoir.stats.skippedCount, 1)

  const sync = reservoir.admit(
    proposal({
      id: 'd',
      level: 190,
      timestampMs: 400,
      ordinal: 4,
      importance: 1,
      quality: 0.95,
    }),
  )
  assert.equal(sync.action, 'replace')
  assert.equal(sync.promote, true)
  assert.ok(sync.token !== null)
  assert.ok(sync.evicts !== null)
  assert.equal(reservoir.scratchInUse, true)
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.id).sort(),
    ['a', 'b', 'c'],
  )
  assert.throws(
    () =>
      reservoir.admit(
        proposal({ id: 'while-pending', level: 210, timestampMs: 500, ordinal: 5 }),
      ),
    /pending/,
  )
  assert.equal(reservoir.abort(sync.token), true)
  assert.equal(reservoir.scratchInUse, false)
  assert.equal(reservoir.retainedCount, 3)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'd'), false)

  await assert.rejects(
    reservoir.capture(
      proposal({
        id: 'd-fail',
        level: 190,
        timestampMs: 500,
        ordinal: 5,
        importance: 1,
        quality: 0.95,
      }),
      () => {
        renderCalls.push('d-fail')
        throw new Error('render failed')
      },
    ),
    /render failed/,
  )
  assert.equal(reservoir.retainedCount, 3)
  assert.equal(reservoir.scratchInUse, false)
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.id).sort(),
    ['a', 'b', 'c'],
  )

  const committed = await reservoir.capture(
    proposal({
      id: 'd-ok',
      level: 190,
      timestampMs: 600,
      ordinal: 6,
      importance: 1,
      quality: 0.95,
    }),
    () => {
      renderCalls.push('d-ok')
      return 'payload-d-ok'
    },
  )
  assert.equal(committed?.id, 'd-ok')
  assert.equal(committed?.payload, 'payload-d-ok')
  assert.equal(reservoir.retainedCount, 3)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'd-ok'), true)
  assert.equal(reservoir.stats.evictedCount, 1)
  assert.deepEqual(renderCalls, ['a', 'b', 'c', 'd-fail', 'd-ok'])
})

test('quality upgrades replace the same state slot atomically', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  const descriptor = solidDescriptor(128)
  await reservoir.capture(
    proposal({
      id: 'low',
      level: 128,
      timestampMs: 0,
      ordinal: 0,
      quality: descriptor.quality,
    }),
    () => 'low-payload',
  )
  await assert.rejects(
    reservoir.capture(
      proposal({
        id: 'high-fail',
        level: 128,
        timestampMs: 100,
        ordinal: 1,
        quality: 0.99,
      }),
      () => {
        throw new Error('capture failed')
      },
    ),
    /capture failed/,
  )
  assert.deepEqual(reservoir.retained.map((candidate) => candidate.id), ['low'])
  const upgraded = await reservoir.capture(
    proposal({
      id: 'high',
      level: 128,
      timestampMs: 200,
      ordinal: 2,
      quality: 0.9,
    }),
    () => 'high-payload',
  )
  assert.equal(upgraded?.id, 'high')
  assert.deepEqual(reservoir.retained.map((candidate) => candidate.id), ['high'])
  assert.equal(reservoir.retained[0]?.slot, 0)
  assert.equal(reservoir.stats.evictedCount, 1)
})

test('quality upgrade after ABA targets the returning A occurrence', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 4 })
  await reservoir.capture(
    proposal({
      id: 'a-original',
      level: 50,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.7,
      quality: 0.6,
      stateId: 1,
      eventId: 1,
    }),
    () => 'a-original-payload',
  )
  await reservoir.capture(
    proposal({
      id: 'b',
      level: 160,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.9,
      quality: 0.8,
      stateId: 2,
      eventId: 2,
    }),
    () => 'b-payload',
  )
  await reservoir.capture(
    proposal({
      id: 'a-return',
      level: 50,
      timestampMs: 200,
      ordinal: 2,
      importance: 1,
      quality: 0.6,
      stateId: 1,
      eventId: 3,
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
    () => 'a-return-payload',
  )
  await assert.rejects(
    reservoir.capture(
      proposal({
        id: 'a-return-fail',
        level: 50,
        timestampMs: 250,
        ordinal: 3,
        importance: 1,
        quality: 0.99,
        stateId: 1,
        eventId: 3,
        replacesEventId: 3,
      }),
      () => {
        throw new Error('occurrence capture failed')
      },
    ),
    /occurrence capture failed/,
  )
  assert.equal(
    reservoir.retained.some((candidate) => candidate.id === 'a-return'),
    true,
  )
  const upgraded = await reservoir.capture(
    proposal({
      id: 'a-return-upgraded',
      level: 50,
      timestampMs: 300,
      ordinal: 3,
      importance: 1,
      quality: 0.95,
      stateId: 1,
      eventId: 4,
      replacesEventId: 3,
    }),
    () => 'a-return-upgraded-payload',
  )
  assert.equal(upgraded?.id, 'a-return-upgraded')
  assert.equal(upgraded?.aba, true)
  assert.equal(upgraded?.payload, 'a-return-upgraded-payload')
  const original = reservoir.retained.find((candidate) => candidate.id === 'a-original')
  assert.equal(original?.payload, 'a-original-payload')
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'a-return'), false)
  assert.equal(reservoir.retainedCount, 3)
})

test('static no-fill input keeps one candidate and renders only promotions', async () => {
  const reservoir = createFaceReservoir<string>()
  let renderCalls = 0
  for (let index = 0; index < 100; index++) {
    const retained = await reservoir.capture(
      proposal({
        id: `static-${index}`,
        level: 128,
        timestampMs: index * 100,
        ordinal: index,
      }),
      () => {
        renderCalls += 1
        return `payload-${index}`
      },
    )
    if (index === 0) assert.equal(retained?.id, 'static-0')
    else assert.equal(retained, null)
  }
  assert.equal(renderCalls, 1)
  assert.equal(reservoir.retainedCount, 1)
  assert.equal(reservoir.stats.skippedCount, 99)
  assert.equal(reservoir.allocate().length, 1)
})

test('unrepresented segments get one candidate when capacity allows', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  await reservoir.capture(
    proposal({
      id: 'seg0',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.9,
      quality: 0.9,
      segmentId: 0,
    }),
    () => 'seg0',
  )
  await reservoir.capture(
    proposal({
      id: 'seg1',
      level: 90,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.9,
      quality: 0.9,
      segmentId: 1,
    }),
    () => 'seg1',
  )
  const segmentTwo = await reservoir.capture(
    proposal({
      id: 'seg2',
      level: 140,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.1,
      quality: 0.1,
      segmentId: 2,
    }),
    () => 'seg2',
  )
  assert.equal(segmentTwo?.id, 'seg2')
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.segmentId).sort(),
    [0, 1, 2],
  )
})

test('best candidate per segment survives eviction and ABA does not evict another segment', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  await reservoir.capture(
    proposal({
      id: 'seg0-best',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 1,
      quality: 0.9,
      segmentId: 0,
    }),
    () => 'seg0-best',
  )
  await reservoir.capture(
    proposal({
      id: 'seg0-weak',
      level: 70,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.1,
      quality: 0.1,
      segmentId: 0,
    }),
    () => 'seg0-weak',
  )
  await reservoir.capture(
    proposal({
      id: 'seg1-best',
      level: 100,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.9,
      quality: 0.9,
      segmentId: 1,
    }),
    () => 'seg1-best',
  )
  const next = await reservoir.capture(
    proposal({
      id: 'seg2-best',
      level: 160,
      timestampMs: 300,
      ordinal: 3,
      importance: 1,
      quality: 0.95,
      segmentId: 2,
    }),
    () => 'seg2-best',
  )
  assert.equal(next?.id, 'seg2-best')
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'seg0-best'), true)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'seg1-best'), true)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'seg2-best'), true)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'seg0-weak'), false)

  const abaReservoir = createFaceReservoir<string>({ limit: 3 })
  for (const [index, id] of ['p0', 'p1', 'p2'].entries()) {
    await abaReservoir.capture(
      proposal({
        id,
        level: 40 + index * 60,
        timestampMs: index * 100,
        ordinal: index,
        importance: 0.9,
        quality: 0.9,
        segmentId: index,
      }),
      () => id,
    )
  }
  const aba = await abaReservoir.capture(
    proposal({
      id: 'p0-return',
      level: 40,
      timestampMs: 300,
      ordinal: 3,
      importance: 1,
      quality: 0.9,
      segmentId: 0,
      aba: true,
      stateId: 1,
      eventId: 10,
    }),
    () => 'p0-return',
  )
  assert.equal(aba?.id, 'p0-return')
  assert.equal(abaReservoir.retained.some((candidate) => candidate.id === 'p1'), true)
  assert.equal(abaReservoir.retained.some((candidate) => candidate.id === 'p2'), true)
  assert.equal(abaReservoir.retained.some((candidate) => candidate.id === 'p0-return'), true)
})

test('all 12 detailed slots plus one scratch are enforced and best scores are recomputed', async () => {
  const reservoir = createFaceReservoir<number>()
  for (let index = 0; index < 20; index++) {
    const retained = await reservoir.capture(
      proposal({
        id: `cap-${index}`,
        level: 20 + index * 11,
        timestampMs: index * 100,
        ordinal: index,
        importance: 0.5 + (index % 5) * 0.1,
        quality: 0.4 + (index % 5) * 0.1,
        segmentId: index % 8,
      }),
      () => index,
    )
    if (retained) assert.ok(retained.slot >= 0 && retained.slot < 12)
  }
  assert.equal(reservoir.retainedCount, 12)
  const pending = reservoir.admit(
    proposal({
      id: 'cap-pending',
      level: 250,
      timestampMs: 5000,
      ordinal: 100,
      importance: 1,
      quality: 1,
      segmentId: 0,
    }),
  )
  assert.equal(pending.promote, true)
  assert.equal(reservoir.scratchInUse, true)
  assert.equal(reservoir.retainedCount, 12)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'cap-pending'), false)
  assert.equal(reservoir.abort(pending.token ?? ''), true)
  assert.equal(reservoir.scratchInUse, false)
  assert.equal(reservoir.retainedCount, 12)
})

test('full reservoir honors allocator segment representative before replacement margin', async () => {
  const reservoir = createFaceReservoir<string>()
  for (let index = 0; index < 12; index++) {
    const retained = await reservoir.capture(
      proposal({
        id: `seg0-${index}`,
        level: 20 + index * 20,
        timestampMs: index * 100,
        ordinal: index,
        importance: 0.95,
        quality: 0.95,
        segmentId: 0,
      }),
      () => `seg0-${index}`,
    )
    assert.equal(retained?.id, `seg0-${index}`)
  }
  assert.equal(reservoir.retainedCount, 12)
  const segmentOne = await reservoir.capture(
    proposal({
      id: 'seg1-lower',
      level: 10,
      timestampMs: 1200,
      ordinal: 12,
      importance: 0.1,
      quality: 0.1,
      segmentId: 1,
    }),
    () => 'seg1-lower',
  )
  assert.equal(segmentOne?.id, 'seg1-lower')
  assert.equal(segmentOne?.segmentId, 1)
  assert.equal(reservoir.retainedCount, 12)
  assert.equal(reservoir.stats.evictedCount, 1)
  const segments = reservoir.retained.map((candidate) => candidate.segmentId)
  assert.equal(segments.filter((segmentId) => segmentId === 0).length, 11)
  assert.equal(segments.filter((segmentId) => segmentId === 1).length, 1)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'seg0-0'), true)
})

test('segment representative admission never evicts a protected existing segment representative', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 2 })
  await reservoir.capture(
    proposal({
      id: 'keep-seg0',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.9,
      quality: 0.9,
      segmentId: 0,
    }),
    () => 'keep-seg0',
  )
  await reservoir.capture(
    proposal({
      id: 'keep-seg1',
      level: 100,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.5,
      quality: 0.5,
      segmentId: 1,
    }),
    () => 'keep-seg1',
  )
  const rejected = await reservoir.capture(
    proposal({
      id: 'new-seg2',
      level: 160,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.8,
      quality: 0.8,
      segmentId: 2,
    }),
    () => 'new-seg2',
  )
  assert.equal(rejected, null)
  assert.equal(reservoir.retainedCount, 2)
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.id).sort(),
    ['keep-seg0', 'keep-seg1'],
  )
  assert.equal(reservoir.stats.evictedCount, 0)
  assert.equal(reservoir.scratchInUse, false)
})

test('ABA candidates bypass redundancy, saturate per state and keep metadata through allocation', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  await reservoir.capture(
    proposal({
      id: 'a',
      level: 50,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.7,
      stateId: 1,
      eventId: 1,
    }),
    () => 'a',
  )
  await reservoir.capture(
    proposal({
      id: 'b',
      level: 150,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.9,
      stateId: 2,
      eventId: 2,
    }),
    () => 'b',
  )
  const returned = await reservoir.capture(
    proposal({
      id: 'a-return',
      level: 50,
      timestampMs: 200,
      ordinal: 2,
      importance: 1,
      stateId: 1,
      eventId: 3,
      aba: true,
      matchedEventId: 1,
      matchedStateId: 1,
      matchedTimestampMs: 0,
      matchedOrdinal: 0,
      interveningEventId: 2,
      interveningStateId: 2,
    }),
    () => 'a-return',
  )
  assert.equal(returned?.id, 'a-return')
  assert.equal(returned?.aba, true)
  assert.equal(reservoir.retainedCount, 3)
  const repeatedReturn = await reservoir.capture(
    proposal({
      id: 'a-return-again',
      level: 50,
      timestampMs: 300,
      ordinal: 3,
      importance: 1,
      stateId: 1,
      eventId: 4,
      aba: true,
    }),
    () => 'never',
  )
  assert.equal(repeatedReturn, null)
  assert.equal(reservoir.stats.skippedCount, 1)
  const allocation = reservoir.allocate()
  assert.deepEqual(allocation.map((candidate) => candidate.id), ['a', 'b', 'a-return'])
  const abaCandidate = allocation.find((candidate) => candidate.id === 'a-return')
  assert.ok(abaCandidate)
  assert.equal(abaCandidate.aba, true)
  assert.equal(abaCandidate.matchedEventId, 1)
  assert.equal(abaCandidate.matchedStateId, 1)
  assert.equal(abaCandidate.matchedTimestampMs, 0)
  assert.equal(abaCandidate.matchedOrdinal, 0)
  assert.equal(abaCandidate.interveningEventId, 2)
  assert.equal(abaCandidate.interveningStateId, 2)
  assert.equal(abaCandidate.fallbackRank, 1)
  assert.equal(orderFaceCandidatesForFallback(allocation)[0]?.id, 'a-return')
})

test('online admission re-evaluates through the same allocator instead of frozen scores', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 2 })
  await reservoir.capture(
    proposal({
      id: 'early',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 1,
      quality: 0.9,
      segmentId: 0,
    }),
    () => 'early',
  )
  await reservoir.capture(
    proposal({
      id: 'middle',
      level: 100,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.8,
      quality: 0.8,
      segmentId: 1,
    }),
    () => 'middle',
  )
  const better = await reservoir.capture(
    proposal({
      id: 'better-seg1',
      level: 160,
      timestampMs: 1000,
      ordinal: 2,
      importance: 0.85,
      quality: 0.85,
      segmentId: 1,
    }),
    () => 'better-seg1',
  )
  assert.equal(better?.id, 'better-seg1')
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'early'), true)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'middle'), false)
  const deterministicSkip = await reservoir.capture(
    proposal({
      id: 'later-lower',
      level: 200,
      timestampMs: 2000,
      ordinal: 3,
      importance: 0.2,
      quality: 0.2,
      segmentId: 1,
    }),
    () => 'never',
  )
  assert.equal(deterministicSkip, null)

  const tieReservoir = createFaceReservoir<string>({ limit: 2 })
  await tieReservoir.capture(
    proposal({
      id: 'tie-early',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.8,
      quality: 0.8,
      segmentId: 0,
    }),
    () => 'tie-early',
  )
  await tieReservoir.capture(
    proposal({
      id: 'tie-seg1-early',
      level: 100,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.8,
      quality: 0.8,
      segmentId: 1,
    }),
    () => 'tie-seg1-early',
  )
  const tieSkip = await tieReservoir.capture(
    proposal({
      id: 'tie-seg1-late',
      level: 160,
      timestampMs: 1000,
      ordinal: 2,
      importance: 0.8,
      quality: 0.8,
      segmentId: 1,
    }),
    () => 'never',
  )
  assert.equal(tieSkip, null)
  assert.equal(tieReservoir.retained.some((candidate) => candidate.id === 'tie-seg1-early'), true)
})

test('final greedy allocation uses 35/30/20/15 weights, protects segments and stops redundancy', () => {
  assert.deepEqual(FACE_ALLOCATION_WEIGHTS, {
    importance: 0.35,
    novelty: 0.3,
    quality: 0.2,
    uncoveredSpan: 0.15,
  })
  assert.equal(
    scoreFaceCandidate({ importance: 1, novelty: 0, quality: 0, uncoveredSpan: 0 }),
    0.35,
  )
  assert.equal(
    scoreFaceCandidate({ importance: 0, novelty: 1, quality: 0, uncoveredSpan: 0 }),
    0.3,
  )
  assert.equal(
    scoreFaceCandidate({ importance: 0, novelty: 0, quality: 1, uncoveredSpan: 0 }),
    0.2,
  )
  assert.equal(
    scoreFaceCandidate({ importance: 0, novelty: 0, quality: 0, uncoveredSpan: 1 }),
    0.15,
  )
  assert.equal(
    scoreFaceCandidate({ importance: 1, novelty: 1, quality: 1, uncoveredSpan: 1 }),
    1,
  )

  const staticCandidates = Array.from({ length: 20 }, (_unused, index) =>
    proposal({
      id: `static-${index}`,
      level: 128,
      timestampMs: index * 100,
      ordinal: index,
    }),
  )
  const staticAllocation = allocateFaceCandidates({ candidates: staticCandidates })
  assert.equal(staticAllocation.length, 1)
  assert.equal(staticAllocation[0]?.id, 'static-0')

  const shuffled = [
    proposal({ id: 'late', level: 180, timestampMs: 500, ordinal: 5 }),
    proposal({ id: 'early', level: 40, timestampMs: 0, ordinal: 0 }),
    proposal({ id: 'middle', level: 110, timestampMs: 250, ordinal: 2 }),
  ]
  const shortAllocation = allocateFaceCandidates({ candidates: shuffled })
  assert.deepEqual(shortAllocation.map((candidate) => candidate.id), [
    'early',
    'middle',
    'late',
  ])

  const segmentAllocation = allocateFaceCandidates({
    candidates: [
      proposal({
        id: 'seg0-weak',
        level: 40,
        timestampMs: 0,
        ordinal: 0,
        importance: 0.1,
        quality: 0.1,
        segmentId: 0,
      }),
      proposal({
        id: 'seg0-best',
        level: 70,
        timestampMs: 100,
        ordinal: 1,
        importance: 0.9,
        quality: 0.9,
        segmentId: 0,
      }),
      proposal({
        id: 'seg1-best',
        level: 120,
        timestampMs: 200,
        ordinal: 2,
        importance: 0.2,
        quality: 0.2,
        segmentId: 1,
      }),
      proposal({
        id: 'seg2-best',
        level: 170,
        timestampMs: 300,
        ordinal: 3,
        importance: 0.15,
        quality: 0.15,
        segmentId: 2,
      }),
    ],
    limit: 3,
  })
  assert.deepEqual(segmentAllocation.map((candidate) => candidate.id), [
    'seg0-best',
    'seg1-best',
    'seg2-best',
  ])
  assert.equal(
    segmentAllocation.every((candidate) => candidate.segmentProtected),
    true,
  )

  const spanAllocation = allocateFaceCandidates({
    candidates: [
      proposal({
        id: 'origin',
        level: 40,
        timestampMs: 0,
        ordinal: 0,
        importance: 1,
        quality: 0.8,
      }),
      proposal({
        id: 'near',
        level: 140,
        timestampMs: 100,
        ordinal: 1,
        importance: 1,
        quality: 0.8,
      }),
      proposal({
        id: 'far',
        level: 140,
        timestampMs: 1000,
        ordinal: 2,
        importance: 1,
        quality: 0.8,
      }),
    ],
    limit: 2,
  })
  assert.deepEqual(spanAllocation.map((candidate) => candidate.id), ['origin', 'far'])

  const abaAllocation = allocateFaceCandidates({
    candidates: [
      proposal({ id: 'a', level: 50, timestampMs: 0, ordinal: 0, importance: 0.7 }),
      proposal({ id: 'b', level: 150, timestampMs: 100, ordinal: 1, importance: 0.9 }),
      proposal({
        id: 'a-return',
        level: 50,
        timestampMs: 200,
        ordinal: 2,
        importance: 1,
        aba: true,
        matchedEventId: 1,
        matchedStateId: 1,
      }),
      ...Array.from({ length: 10 }, (_unused, index) =>
        proposal({
          id: `a-extra-${index}`,
          level: 50,
          timestampMs: 300 + index,
          ordinal: 3 + index,
          importance: 0.5,
        }),
      ),
    ],
  })
  assert.deepEqual(abaAllocation.map((candidate) => candidate.id), ['a', 'b', 'a-return'])

  assert.throws(
    () => allocateFaceCandidates({ candidates: staticCandidates, limit: 13 }),
    RangeError,
  )
  assert.throws(
    () =>
      allocateFaceCandidates({
        candidates: [
          proposal({ id: 'same', level: 40, timestampMs: 0, ordinal: 0 }),
          proposal({ id: 'same', level: 80, timestampMs: 100, ordinal: 1 }),
        ],
      }),
    RangeError,
  )
})

test('chronological PTS and ordinal break ties deterministically', () => {
  const allocation = allocateFaceCandidates({
    candidates: [
      proposal({
        id: 'ordinal-3',
        level: 40,
        timestampMs: 100,
        ordinal: 3,
        importance: 0.5,
        quality: 0.7,
      }),
      proposal({
        id: 'ordinal-1',
        level: 80,
        timestampMs: 100,
        ordinal: 1,
        importance: 0.5,
        quality: 0.7,
      }),
      proposal({
        id: 'ordinal-2',
        level: 120,
        timestampMs: 100,
        ordinal: 2,
        importance: 0.5,
        quality: 0.7,
      }),
      proposal({
        id: 'start',
        level: 160,
        timestampMs: 0,
        ordinal: 5,
        importance: 0.5,
        quality: 0.7,
      }),
    ],
  })
  assert.deepEqual(allocation.map((candidate) => candidate.id), [
    'start',
    'ordinal-1',
    'ordinal-2',
    'ordinal-3',
  ])
  assert.throws(() => new FaceReservoir({ limit: 0 }), RangeError)
  assert.throws(() => new FaceReservoir({ limit: 13 }), RangeError)
})

test('synchronous captureSync supports native protocol packets and only-promotion rendering', () => {
  const reservoir = createFaceReservoir<string>({ limit: 2 })
  let renders = 0
  const first = reservoir.captureSync(
    proposal({
      id: 'native-1',
      level: 50,
      timestampMs: 100,
      ordinal: 0,
      quality: 0.7,
    }),
    (decision) => {
      assert.equal(decision.action, 'retain')
      renders += 1
      return 'payload-1'
    },
  )
  assert.equal(first?.id, 'native-1')
  const duplicate = reservoir.captureSync(
    proposal({
      id: 'native-2',
      level: 50,
      timestampMs: 200,
      ordinal: 1,
      quality: 0.7,
    }),
    () => {
      renders += 1
      return 'payload-2'
    },
  )
  assert.equal(duplicate, null)
  assert.equal(renders, 1)
  assert.equal(reservoir.retainedCount, 1)
})

test('improving grayscale ramp keeps one occurrence and replaces with actual PTS/ordinal', async () => {
  const detector = createFaceEventDetector()
  const reservoir = createFaceReservoir<string>()
  const levels = [40, 52, 64, 76]
  const proposalIds = new Set<string>()
  let renders = 0
  for (const [index, level] of levels.entries()) {
    const decision = detector.observe({
      descriptor: solidDescriptor(level),
      timestampMs: index * 100,
      ordinal: index,
    })
    assert.equal(decision.promote, true)
    assert.ok(decision.proposal)
    const candidateProposal = decision.proposal
    assert.equal(candidateProposal.timestampMs, index * 100)
    assert.equal(candidateProposal.ordinal, index)
    proposalIds.add(candidateProposal.id)
    const retained = await reservoir.capture(candidateProposal, () => {
      renders += 1
      return `frame-${level}`
    })
    assert.ok(retained)
  }
  assert.equal(proposalIds.size, 4)
  assert.equal(renders, 4)
  assert.equal(reservoir.retainedCount, 2)
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.descriptor.meanLuma).sort((left, right) => left - right),
    [40, 76],
  )
  const evolved = reservoir.retained.find((candidate) => candidate.descriptor.meanLuma === 76)
  assert.equal(evolved?.timestampMs, 300)
  assert.equal(evolved?.ordinal, 3)
  assert.equal(reservoir.retained.some((candidate) => candidate.id === reservoir.retained[0]?.id), true)
})

test('uncommitted proposals do not become the retained reference for later observations', async () => {
  const detector = createFaceEventDetector()
  const reservoir = createFaceReservoir<string>({ limit: 2 })
  const resolveRetainedReference = (occurrenceId: number) =>
    reservoir.retainedReferenceFor(occurrenceId)
  const observe = (level: number, ordinal: number) =>
    detector.observe({
      descriptor: solidDescriptor(level),
      timestampMs: ordinal * 100,
      ordinal,
      resolveRetainedReference,
    })

  const opening = observe(40, 0)
  assert.ok(opening.proposal)
  await reservoir.capture(opening.proposal, () => 'payload-40')
  const second = observe(52, 1)
  assert.equal(second.event?.kind, 'cumulative-change')
  assert.ok(second.proposal)
  await reservoir.capture(second.proposal, () => 'payload-52')
  const occurrenceId = second.event?.id ?? -1
  assert.equal(reservoir.retainedReferenceFor(occurrenceId)?.descriptor.meanLuma, 52)

  const abortedProposal = observe(64, 2)
  assert.equal(abortedProposal.promote, true)
  assert.equal(abortedProposal.proposal?.eventId, occurrenceId)
  const abortedPlan = reservoir.admit(abortedProposal.proposal)
  assert.equal(abortedPlan.promote, true)
  assert.equal(reservoir.abort(abortedPlan.token ?? ''), true)
  assert.equal(detector.currentState?.descriptor.meanLuma, 64)
  assert.equal(reservoir.retainedReferenceFor(occurrenceId)?.descriptor.meanLuma, 52)

  // WHY: 68 is sub-threshold from the rejected 64 (delta 4) but meaningful from the retained 52 (delta 16).
  const followUp = observe(68, 3)
  assert.equal(followUp.promote, true)
  assert.equal(followUp.proposal?.timestampMs, 300)
  assert.equal(followUp.proposal?.ordinal, 3)
  assert.equal(followUp.proposal?.eventId, occurrenceId)
  assert.equal(followUp.proposal?.replacesEventId, occurrenceId)
  assert.equal(followUp.proposal?.descriptor.meanLuma, 68)
  const committed = await reservoir.capture(followUp.proposal, () => 'payload-68')
  assert.equal(committed?.descriptor.meanLuma, 68)
  assert.equal(reservoir.retainedReferenceFor(occurrenceId)?.descriptor.meanLuma, 68)
  assert.equal(reservoir.retainedReferenceFor(9999), null)
  assert.equal(reservoir.retainedCount, 2)

  const detectorTwo = createFaceEventDetector()
  const reservoirTwo = createFaceReservoir<string>({ limit: 2 })
  const resolveTwo = (occurrenceId: number) => reservoirTwo.retainedReferenceFor(occurrenceId)
  const observeTwo = (level: number, ordinal: number) =>
    detectorTwo.observe({
      descriptor: solidDescriptor(level),
      timestampMs: ordinal * 100,
      ordinal,
      resolveRetainedReference: resolveTwo,
    })
  const openTwo = observeTwo(40, 0)
  await reservoirTwo.capture(openTwo.proposal!, () => 'open-two')
  const secondTwo = observeTwo(52, 1)
  await reservoirTwo.capture(secondTwo.proposal!, () => 'second-two')
  const abortedTwo = observeTwo(64, 2)
  const planTwo = reservoirTwo.admit(abortedTwo.proposal!)
  assert.equal(reservoirTwo.abort(planTwo.token ?? ''), true)
  // WHY: 72 is in the below-thresholds band from rejected 64 (delta 8) but meaningful from 52 (delta 20).
  const followUpTwo = observeTwo(72, 3)
  assert.equal(followUpTwo.promote, true)
  assert.equal(followUpTwo.proposal?.timestampMs, 300)
  assert.equal(followUpTwo.proposal?.descriptor.meanLuma, 72)
  assert.equal(followUpTwo.proposal?.eventId, secondTwo.event?.id)
})

test('retainedReferenceFor reflects actual reservation and eviction', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 2 })
  await reservoir.capture(
    proposal({
      id: 'kept',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.9,
      quality: 0.9,
      segmentId: 0,
      eventId: 1,
    }),
    () => 'kept',
  )
  await reservoir.capture(
    proposal({
      id: 'replaceable',
      level: 100,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.5,
      quality: 0.5,
      segmentId: 1,
      eventId: 2,
    }),
    () => 'replaceable',
  )
  assert.equal(reservoir.retainedReferenceFor(1)?.descriptor.meanLuma, 40)
  assert.equal(reservoir.retainedReferenceFor(2)?.descriptor.meanLuma, 100)
  const replacement = await reservoir.capture(
    proposal({
      id: 'replacement',
      level: 160,
      timestampMs: 200,
      ordinal: 2,
      importance: 1,
      quality: 1,
      segmentId: 1,
      eventId: 3,
    }),
    () => 'replacement',
  )
  assert.equal(replacement?.id, 'replacement')
  assert.equal(reservoir.retainedReferenceFor(1)?.descriptor.meanLuma, 40)
  assert.equal(reservoir.retainedReferenceFor(2), null)
  assert.equal(reservoir.retainedReferenceFor(3)?.descriptor.meanLuma, 160)
})

test('rejected IDs cannot poison the committed comparison cache across admissions', async () => {
  const reservoir = createFaceReservoir<string>({ limit: 1 })
  const anchor = await reservoir.capture(
    proposal({
      id: 'anchor',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 1,
      quality: 0.9,
    }),
    () => 'anchor',
  )
  assert.equal(anchor?.id, 'anchor')
  for (let index = 0; index < 512; index++) {
    const skipped = await reservoir.capture(
      proposal({
        id: `skip-${index}`,
        level: 40,
        timestampMs: 100 + index,
        ordinal: index + 1,
        importance: 0.5,
        quality: 0.5,
      }),
      () => 'never',
    )
    assert.equal(skipped, null)
  }
  assert.equal(reservoir.retainedCount, 1)
  assert.equal(reservoir.retained[0]?.id, 'anchor')

  const rejected = await reservoir.capture(
    proposal({
      id: 'reused',
      level: 40,
      timestampMs: 1000,
      ordinal: 600,
      importance: 0.5,
      quality: 0.5,
    }),
    () => 'never',
  )
  assert.equal(rejected, null)
  const admitted = await reservoir.capture(
    proposal({
      id: 'reused',
      level: 200,
      timestampMs: 1100,
      ordinal: 601,
      importance: 1,
      quality: 1,
    }),
    () => 'reused-payload',
  )
  assert.equal(admitted?.id, 'reused')
  assert.equal(admitted?.payload, 'reused-payload')
  assert.equal(admitted?.descriptor.meanLuma, 200)
  assert.equal(reservoir.retainedCount, 1)
  assert.equal(reservoir.retained[0]?.descriptor.meanLuma, 200)
})

test('committed comparison cache stays bounded and avoids rescanning unchanged retained pairs', async () => {
  assert.equal(FACE_MAX_COMMITTED_PAIR_ENTRIES, 66)
  const reservoir = createFaceReservoir<string>()
  for (let index = 0; index < 12; index++) {
    const retained = await reservoir.capture(
      proposal({
        id: `cache-anchor-${index}`,
        level: 20 + index * 20,
        timestampMs: index * 100,
        ordinal: index,
        importance: 0.95,
        quality: 0.95,
        segmentId: 0,
      }),
      () => `cache-anchor-${index}`,
    )
    assert.equal(retained?.id, `cache-anchor-${index}`)
  }
  const warm = await reservoir.capture(
    proposal({
      id: 'cache-warm',
      level: 10,
      timestampMs: 1200,
      ordinal: 12,
      importance: 0.1,
      quality: 0.1,
      segmentId: 0,
    }),
    () => 'never',
  )
  assert.equal(warm, null)
  assert.equal(reservoir.retainedCount, 12)
  assert.equal(
    reservoir.stats.committedPairEntries <= FACE_MAX_COMMITTED_PAIR_ENTRIES,
    true,
  )
  assert.ok(reservoir.stats.committedPairEntries > 0)
  const before = reservoir.stats.pairComparisons
  const proposals = 64
  for (let index = 0; index < proposals; index++) {
    const rejected = await reservoir.capture(
      proposal({
        id: `cache-rejected-${index}`,
        level: 10,
        timestampMs: 1300 + index,
        ordinal: 13 + index,
        importance: 0.1,
        quality: 0.1,
        segmentId: 0,
      }),
      () => 'never',
    )
    assert.equal(rejected, null)
  }
  const after = reservoir.stats
  assert.equal(after.retainedCount, 12)
  assert.equal(after.committedPairEntries <= FACE_MAX_COMMITTED_PAIR_ENTRIES, true)
  const delta = after.pairComparisons - before
  assert.ok(
    delta <= proposals * 14,
    `expected cached retained pairs, got ${delta} comparisons for ${proposals} proposals`,
  )
})

test('speculative proposals stay out of committed pairs and replacement invalidates evicted pairs', async () => {
  const single = createFaceReservoir<string>({ limit: 1 })
  await single.capture(
    proposal({
      id: 'only',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 1,
      quality: 0.9,
    }),
    () => 'only',
  )
  const singleBefore = single.stats.pairComparisons
  for (let index = 0; index < 32; index++) {
    const rejected = await single.capture(
      proposal({
        id: `speculative-${index}`,
        level: 60 + index,
        timestampMs: 100 + index,
        ordinal: index + 1,
        importance: 0.1,
        quality: 0.1,
      }),
      () => 'never',
    )
    assert.equal(rejected, null)
  }
  const singleAfter = single.stats
  assert.equal(singleAfter.committedPairEntries, 0)
  assert.ok(
    singleAfter.pairComparisons - singleBefore <= 32,
    `speculative pairs must stay local, got ${singleAfter.pairComparisons - singleBefore} comparisons`,
  )

  const reservoir = createFaceReservoir<string>({ limit: 2 })
  await reservoir.capture(
    proposal({
      id: 'pair-a',
      level: 40,
      timestampMs: 0,
      ordinal: 0,
      importance: 0.9,
      quality: 0.5,
      segmentId: 0,
      eventId: 1,
    }),
    () => 'pair-a',
  )
  await reservoir.capture(
    proposal({
      id: 'pair-b',
      level: 120,
      timestampMs: 100,
      ordinal: 1,
      importance: 0.9,
      quality: 0.5,
      segmentId: 1,
      eventId: 2,
    }),
    () => 'pair-b',
  )
  const warm = await reservoir.capture(
    proposal({
      id: 'pair-c',
      level: 180,
      timestampMs: 200,
      ordinal: 2,
      importance: 0.1,
      quality: 0.1,
      segmentId: 0,
    }),
    () => 'never',
  )
  assert.equal(warm, null)
  assert.ok(reservoir.stats.committedPairEntries > 0)
  assert.equal(
    reservoir.stats.committedPairEntries <= FACE_MAX_COMMITTED_PAIR_ENTRIES,
    true,
  )
  const replacement = await reservoir.capture(
    proposal({
      id: 'pair-a-upgrade',
      level: 40,
      timestampMs: 300,
      ordinal: 3,
      importance: 0.9,
      quality: 0.9,
      segmentId: 0,
      eventId: 1,
      replacesEventId: 1,
    }),
    () => 'pair-a-upgrade',
  )
  assert.equal(replacement?.id, 'pair-a-upgrade')
  assert.equal(reservoir.retainedCount, 2)
  assert.equal(reservoir.stats.committedPairEntries, 0)
  assert.equal(reservoir.stats.evictedCount, 1)
})

test('mixed-grid pairs stay directional and online admission matches fresh allocation', async () => {
  const width = 96
  const height = 54
  const wideRgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const level = x % 2 === 0 ? 128 : 148
      const offset = (y * width + x) * 4
      wideRgba[offset] = level
      wideRgba[offset + 1] = level
      wideRgba[offset + 2] = level
      wideRgba[offset + 3] = 255
    }
  }
  const narrowRgba = Buffer.alloc(48 * height * 4)
  for (let index = 0; index < 48 * height; index++) {
    const offset = index * 4
    narrowRgba[offset] = 128
    narrowRgba[offset + 1] = 128
    narrowRgba[offset + 2] = 128
    narrowRgba[offset + 3] = 255
  }
  const wide = describeFaceFrame({ rgba: wideRgba, width: 96, height: 54 })
  const narrow = describeFaceFrame({ rgba: narrowRgba, width: 48, height: 54 })
  assert.deepEqual([wide.lumaWidth, wide.lumaHeight], [96, 54])
  assert.deepEqual([narrow.lumaWidth, narrow.lumaHeight], [48, 54])
  assert.equal(areFaceDescriptorsSimilar({ left: wide, right: narrow }), false)
  assert.equal(areFaceDescriptorsSimilar({ left: narrow, right: wide }), true)

  const solidAt = (level: number, solidWidth: number, solidHeight: number) => {
    const rgba = Buffer.alloc(solidWidth * solidHeight * 4)
    for (let index = 0; index < solidWidth * solidHeight; index++) {
      const offset = index * 4
      rgba[offset] = level
      rgba[offset + 1] = level
      rgba[offset + 2] = level
      rgba[offset + 3] = 255
    }
    return describeFaceFrame({ rgba, width: solidWidth, height: solidHeight })
  }
  const c = solidAt(140, 48, 54)
  const probeDescriptor = solidAt(80, 96, 54)
  const strongDescriptor = solidAt(200, 96, 54)
  const reservoir = createFaceReservoir<string>({ limit: 3 })
  const initial: FaceCandidateProposal[] = [
    { id: 'a', descriptor: wide, timestampMs: 0, ordinal: 0, importance: 0.8, quality: 0.8, segmentId: 0 },
    { id: 'b', descriptor: narrow, timestampMs: 100, ordinal: 1, importance: 0.5, quality: 0.5, segmentId: 1 },
    { id: 'c', descriptor: c, timestampMs: 200, ordinal: 2, importance: 0.4, quality: 0.4, segmentId: 1 },
  ]
  for (const candidate of initial) {
    const retained = await reservoir.capture(candidate, () => candidate.id)
    assert.equal(retained?.id, candidate.id)
  }
  assert.equal(reservoir.retainedCount, 3)

  const probe: FaceCandidateProposal = {
    id: 'probe',
    descriptor: probeDescriptor,
    timestampMs: 300,
    ordinal: 3,
    importance: 0.1,
    quality: 0.1,
    segmentId: 0,
  }
  const freshProbe = allocateFaceCandidates({
    candidates: [...reservoir.retained, probe],
    limit: 3,
  })
  const probeDecision = reservoir.admit(probe)
  assert.equal(probeDecision.promote, true)
  assert.ok(probeDecision.token)
  reservoir.commit(probeDecision.token, 'probe')
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.id).sort(),
    freshProbe.map((candidate) => candidate.id).sort(),
  )

  const strong: FaceCandidateProposal = {
    id: 'strong',
    descriptor: strongDescriptor,
    timestampMs: 400,
    ordinal: 4,
    importance: 1,
    quality: 1,
    segmentId: 0,
  }
  const freshStrong = allocateFaceCandidates({
    candidates: [...reservoir.retained, strong],
    limit: 3,
  })
  assert.equal(freshStrong.some((candidate) => candidate.id === 'a'), false)
  assert.deepEqual(
    freshStrong.map((candidate) => candidate.id).sort(),
    ['b', 'probe', 'strong'],
  )
  const strongDecision = reservoir.admit(strong)
  assert.equal(strongDecision.promote, true)
  assert.equal(strongDecision.action, 'replace')
  assert.equal(strongDecision.evicts, 'a')
  assert.ok(strongDecision.token)
  reservoir.commit(strongDecision.token, 'strong')
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.id).sort(),
    freshStrong.map((candidate) => candidate.id).sort(),
  )
  assert.equal(
    reservoir.stats.committedPairEntries <= FACE_MAX_COMMITTED_PAIR_ENTRIES,
    true,
  )

  const mixedOnly = createFaceReservoir<string>({ limit: 2 })
  await mixedOnly.capture(initial[0]!, () => 'wide')
  await mixedOnly.capture(initial[1]!, () => 'narrow')
  const mixedProbe: FaceCandidateProposal = {
    id: 'mixed-probe',
    descriptor: probeDescriptor,
    timestampMs: 200,
    ordinal: 2,
    importance: 0.1,
    quality: 0.1,
    segmentId: 0,
  }
  const mixedDecision = mixedOnly.admit(mixedProbe)
  if (mixedDecision.promote && mixedDecision.token) {
    mixedOnly.commit(mixedDecision.token, 'mixed-probe')
  }
  assert.equal(mixedOnly.stats.committedPairEntries, 0)
})

test('detector segment split retains protected scene-cut seed over reappearance victim', async () => {
  const width = 96
  const height = 54
  const random = (seed: number) => {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let value = state
      value = Math.imul(value ^ (value >>> 15), value | 1)
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
  }
  const tileOf = (x: number, y: number) =>
    Math.floor((y * 8) / height) * 12 + Math.min(11, Math.floor((x * 12) / width))
  const shuffledMask = (seed: number) => {
    const next = random(seed)
    const high = new Uint8Array(96)
    const order = Array.from({ length: 96 }, (_unused, index) => index)
    for (let index = order.length - 1; index > 0; index--) {
      const swap = Math.floor(next() * (index + 1))
      const current = order[index]
      order[index] = order[swap] ?? 0
      order[swap] = current ?? 0
    }
    for (let index = 0; index < 48; index++) high[order[index] ?? 0] = 1
    return high
  }
  const complementMask = (mask: Uint8Array) => {
    const result = new Uint8Array(96)
    for (let index = 0; index < 96; index++) result[index] = mask[index] === 1 ? 0 : 1
    return result
  }
  const flipMask = (mask: Uint8Array, seed: number, flips: number) => {
    const next = random(seed)
    const ones = Array.from({ length: 96 }, (_unused, index) => index).filter(
      (index) => mask[index] === 1,
    )
    const zeros = Array.from({ length: 96 }, (_unused, index) => index).filter(
      (index) => mask[index] === 0,
    )
    for (const values of [ones, zeros]) {
      for (let index = values.length - 1; index > 0; index--) {
        const swap = Math.floor(next() * (index + 1))
        const current = values[index]
        values[index] = values[swap] ?? 0
        values[swap] = current ?? 0
      }
    }
    const result = Uint8Array.from(mask)
    for (let index = 0; index < flips; index++) {
      result[ones[index] ?? 0] = 0
      result[zeros[index] ?? 0] = 1
    }
    return result
  }
  const makeState = (lowTexture: boolean, mask: Uint8Array, phaseSeed: number) => {
    const period = lowTexture ? 16 : 14
    const rgba = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const tile = mask[tileOf(x, y)] === 1 ? 1 : 0
        const pos = (((x + y + phaseSeed) % period) + period) % period
        const threshold = tile === 1 ? period - 1 : 1
        const level = pos < threshold ? 255 : 0
        const offset = (y * width + x) * 4
        rgba[offset] = level
        rgba[offset + 1] = level
        rgba[offset + 2] = level
        rgba[offset + 3] = 255
      }
    }
    return describeFaceFrame({ rgba, width, height })
  }
  const solidGray64 = () => {
    const rgba = Buffer.alloc(width * height * 4)
    for (let index = 0; index < width * height; index++) {
      const offset = index * 4
      rgba[offset] = 64
      rgba[offset + 1] = 64
      rgba[offset + 2] = 64
      rgba[offset + 3] = 255
    }
    return describeFaceFrame({ rgba, width, height })
  }
  const matchedMask = shuffledMask(102)
  const masks = Array.from({ length: 10 }, (_unused, index) =>
    index === 1 ? complementMask(matchedMask) : shuffledMask(100 + index),
  )
  const states = Array.from({ length: 12 }, (_unused, index) => {
    if (index === 11) return makeState(true, matchedMask, 2 * 3)
    if (index === 10) return makeState(true, flipMask(matchedMask, 999, 30), 2 * 3)
    return makeState(index % 2 === 0, masks[index] ?? matchedMask, index * 3)
  })
  const detector = createFaceEventDetector({ maxAdjacencyGapMs: Number.POSITIVE_INFINITY })
  const reservoir = createFaceReservoir<string>({
    limit: 12,
    resolveSegment: (eventId) => detector.segmentForEvent(eventId),
  })
  for (let index = 0; index < 12; index++) {
    const decision = detector.observe({
      descriptor: states[index]!,
      timestampMs: index === 11 ? 100000 : 0,
      ordinal: index,
      regionId: 'animation',
      durationMs: 100,
      resolveRetainedReference: (occurrenceId) => reservoir.retainedReferenceFor(occurrenceId),
    })
    assert.equal(decision.promote, true)
    assert.ok(decision.proposal)
    const retained = await reservoir.capture(decision.proposal, () => `frame-${index}`)
    assert.ok(retained)
  }
  assert.equal(reservoir.retainedCount, 12)
  const cut = detector.observe({
    descriptor: solidGray64(),
    timestampMs: 100000,
    ordinal: 12,
    regionId: 'animation',
    durationMs: 100,
    resolveRetainedReference: (occurrenceId) => reservoir.retainedReferenceFor(occurrenceId),
  })
  assert.equal(cut.reason, 'scene-cut')
  assert.equal(cut.promote, true)
  assert.ok(cut.proposal)
  assert.equal(cut.proposal.segmentId, 1)
  assert.equal(detector.segments.length, 2)
  assert.equal(detector.segments[0]?.usefulEventCount, 12)
  assert.equal(detector.segments[1]?.usefulEventCount, 1)
  const fresh = allocateFaceCandidates({
    candidates: [...reservoir.retained, cut.proposal],
    limit: 12,
    resolveSegment: (eventId) => detector.segmentForEvent(eventId),
  })
  const promoted = fresh.find((candidate) => candidate.id === cut.proposal?.id)
  assert.ok(promoted)
  assert.equal(promoted.allocationReason, 'seed')
  assert.equal(promoted.segmentProtected, true)
  const excluded = reservoir.retained.filter(
    (candidate) => !fresh.some((selected) => selected.id === candidate.id),
  )
  assert.equal(excluded.length, 1)
  assert.equal(excluded[0]?.eventId, 12)
  const decision = reservoir.admit(cut.proposal)
  assert.equal(decision.action, 'replace')
  assert.equal(decision.promote, true)
  assert.equal(decision.evicts, excluded[0]?.id)
  assert.ok(decision.token)
  reservoir.commit(decision.token, 'gray')
  assert.equal(reservoir.retainedCount, 12)
  assert.equal(reservoir.retained.some((candidate) => candidate.eventId === 13), true)
  assert.equal(reservoir.retained.some((candidate) => candidate.eventId === 12), false)
  assert.equal(reservoir.retained.filter((candidate) => candidate.segmentId === 0).length, 11)
  assert.equal(reservoir.retained.filter((candidate) => candidate.segmentId === 1).length, 1)
})

test('declining-quality grayscale ramp still keeps the latest observed state', async () => {
  const detector = createFaceEventDetector()
  const reservoir = createFaceReservoir<string>()
  const levels = [128, 140, 152, 164, 176, 188, 200, 212, 224]
  for (const [index, level] of levels.entries()) {
    const decision = detector.observe({
      descriptor: solidDescriptor(level),
      timestampMs: index * 100,
      ordinal: index,
    })
    if (decision.promote && decision.proposal) {
      await reservoir.capture(decision.proposal, () => `frame-${level}`)
    }
  }
  assert.equal(reservoir.retainedCount, 2)
  assert.deepEqual(
    reservoir.retained.map((candidate) => candidate.descriptor.meanLuma).sort((left, right) => left - right),
    [128, 224],
  )
  assert.equal(reservoir.retained.find((candidate) => candidate.descriptor.meanLuma === 224)?.timestampMs, 800)
  assert.equal(detector.currentState?.descriptor.meanLuma, 224)
})

test('detector decisions map directly into reservoir proposals and preserve ABA metadata', async () => {
  const detector = createFaceEventDetector()
  const reservoir = createFaceReservoir<string>()
  const stateA = checkerDescriptor(0)
  const stateB = checkerDescriptor(1)
  const observations = [
    { descriptor: stateA, timestampMs: 0, ordinal: 0 },
    { descriptor: stateB, timestampMs: 100, ordinal: 1 },
    { descriptor: stateA, timestampMs: 200, ordinal: 2 },
  ]
  let renders = 0
  for (const observation of observations) {
    const decision = detector.observe(observation)
    assert.equal(decision.promote, true)
    const parentEvent = decision.event
    assert.ok(parentEvent)
    const matched = parentEvent.matchedEventId === null
      ? undefined
      : detector.events.find((candidate) => candidate.id === parentEvent.matchedEventId)
    const retained = await reservoir.capture(decision.proposal ?? {
      id: 'missing-proposal',
      descriptor: observation.descriptor,
      timestampMs: observation.timestampMs,
      ordinal: observation.ordinal,
    }, () => {
      renders += 1
      return `frame-${parentEvent.id}`
    })
    assert.equal(retained?.eventId, parentEvent.id)
    if (parentEvent.aba) {
      assert.equal(retained?.aba, true)
      assert.equal(retained?.matchedEventId, matched?.id ?? null)
      assert.equal(retained?.matchedTimestampMs, matched?.startTimestampMs ?? null)
    }
  }
  assert.equal(renders, 3)
  const allocation = reservoir.allocate()
  assert.deepEqual(allocation.map((candidate) => candidate.id), [
    'face-proposal-1',
    'face-proposal-2',
    'face-proposal-3',
  ])
  assert.equal(allocation[2]?.aba, true)
  assert.equal(allocation[2]?.matchedEventId, 1)
  assert.equal(allocation[2]?.matchedStateId, 1)
  assert.equal(allocation[2]?.interveningEventId, 2)
  assert.equal(allocation[2]?.interveningStateId, 2)

  const returningEventId = detector.currentState?.eventId
  assert.ok(returningEventId !== null && returningEventId !== undefined)
  const higherQualityA = Object.freeze({
    ...stateA,
    quality: Math.min(1, stateA.quality + 0.2),
  })
  const upgradeDecision = detector.observe({
    descriptor: higherQualityA,
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(upgradeDecision.event?.kind, 'quality-upgrade')
  assert.equal(upgradeDecision.proposal?.replacesEventId, returningEventId)
  assert.ok(upgradeDecision.proposal)
  const upgraded = await reservoir.capture(upgradeDecision.proposal, () => 'frame-upgrade')
  assert.ok(upgraded)
  assert.equal(upgraded.aba, true)
  assert.equal(reservoir.retainedCount, 3)
  assert.equal(
    reservoir.retained.find((candidate) => candidate.id === 'face-proposal-1')?.payload,
    'frame-1',
  )
  assert.equal(reservoir.retained.some((candidate) => candidate.id === 'face-proposal-3'), false)
  const afterUpgrade = reservoir.allocate()
  assert.deepEqual(
    afterUpgrade.map((candidate) => candidate.id),
    ['face-proposal-1', 'face-proposal-2', 'face-proposal-4'],
  )
  assert.equal(afterUpgrade[2]?.aba, true)
})

test('segment lookup resolves reassigned segments for reservoir and final allocation', async () => {
  let boundary = Number.POSITIVE_INFINITY
  const reservoir = createFaceReservoir<string>({
    limit: 6,
    resolveSegment: (eventId) => (eventId >= boundary ? 1 : 0),
  })
  for (let eventId = 1; eventId <= 5; eventId++) {
    await reservoir.capture(
      proposal({
        id: `event-${eventId}`,
        level: 30 + eventId * 30,
        timestampMs: eventId * 100,
        ordinal: eventId,
        importance: 0.5,
        quality: 0.6,
        segmentId: 0,
        eventId,
      }),
      () => `payload-${eventId}`,
    )
  }
  boundary = 4
  const allocation = reservoir.allocate()
  for (const candidate of allocation) {
    const expected = (candidate.eventId ?? 0) >= 4 ? 1 : 0
    assert.equal(candidate.segmentId, expected)
  }
  const resolvedNew = await reservoir.capture(
    proposal({
      id: 'event-6',
      level: 210,
      timestampMs: 600,
      ordinal: 6,
      importance: 1,
      quality: 0.9,
      segmentId: 0,
      eventId: 6,
    }),
    () => 'payload-6',
  )
  assert.equal(resolvedNew?.segmentId, 1)
})

test('512 same-view alternating observations saturate render admissions', async () => {
  const detector = createFaceEventDetector()
  const reservoir = createFaceReservoir<string>()
  const stateA = checkerDescriptor(0)
  const stateB = checkerDescriptor(1)
  let renders = 0
  for (let index = 0; index < 512; index++) {
    const decision = detector.observe({
      descriptor: index % 2 === 0 ? stateA : stateB,
      timestampMs: index * 100,
      ordinal: index,
      regionId: 'g',
    })
    if (decision.promote && decision.proposal) {
      const retained = await reservoir.capture(decision.proposal, () => {
        renders += 1
        return `frame-${index}`
      })
      assert.ok(retained)
    }
  }
  assert.equal(renders, 4)
  assert.equal(detector.events.length, 4)
  assert.equal(detector.metadata.abaEventCount, 2)
  assert.equal(reservoir.retainedCount, 4)
})
