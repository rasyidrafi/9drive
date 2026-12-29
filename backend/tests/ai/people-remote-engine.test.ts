import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { execute, THUMBNAIL_FILE } from '../../src/modules/ai/people-remote-engine.js'
import { frameDigest } from '../../src/modules/ai/input-rendition.js'
import { groupingContract, type GroupingRequest } from '../../src/modules/ai/people-remote-contract.js'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { faceProfileId, faceVector } from './face-fixture.js'

beforeAll(loadProfileCatalog)

const LEFT = '11111111-1111-4111-8111-111111111111'
const RIGHT = '22222222-2222-4222-8222-222222222222'

function person(id: string) {
  return { id, hidden: false }
}

function member(index: number, personId: string | null) {
  const id = index.toString(16).padStart(64, '0')
  return {
    id, fileId: `file-${index}`, resultId: `result-${index}`, slot: 0, space: faceProfileId, personId,
    confirmed: false, core: true, rejected: [], skipped: false,
  }
}

function duplicateAlbums(complete: boolean): GroupingRequest {
  const faces = [member(1, LEFT), member(2, LEFT), member(3, RIGHT), member(4, RIGHT)]
  const book = {
    people: { [LEFT]: person(LEFT), [RIGHT]: person(RIGHT) },
    faces: Object.fromEntries(faces.map((face) => [face.id, face])),
  }
  return {
    scope: { ...groupingContract(faceProfileId), snapshot: LEFT },
    book,
    input: { target: RIGHT, complete, vectors: faces.map((face) => [face.id, faceVector(1)]),
      active: faces.map((face) => face.id) },
  }
}

async function workspace(): Promise<{ root: string; outputDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'people-engine-'))
  const outputDir = join(root, 'out')
  await mkdir(outputDir)
  return { root, outputDir }
}

test('external thumbnail computes the bounded crop without touching originals', async () => {
  const { root, outputDir } = await workspace()
  try {
    const preview = await sharp({
      create: { width: 400, height: 400, channels: 3, background: 'red' },
    }).withMetadata().png().toBuffer()
    const input = join(root, 'preview.png')
    await writeFile(input, preview)
    const result = await execute({
      task: 'people.thumbnail',
      input,
      outputDir,
      params: { box: [0, 0, 0.5, 0.5], digest: frameDigest(preview) },
      signal: new AbortController().signal,
    })
    assert.equal(result['file'], THUMBNAIL_FILE)
    const rendered = await readFile(join(outputDir, THUMBNAIL_FILE))
    const metadata = await sharp(rendered).metadata()
    assert.equal(metadata.format, 'webp')
    assert.equal(metadata.exif, undefined)
    assert.equal(metadata.icc, undefined)
    assert.ok((metadata.width ?? 0) <= 192)
    assert.ok((metadata.height ?? 0) <= 192)
    assert.equal(result['bytes'], rendered.length)
    assert.deepEqual(await readFile(input), preview)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external thumbnail rejects a wrong digest without writing an artifact', async () => {
  const { root, outputDir } = await workspace()
  try {
    const input = join(root, 'preview.png')
    const preview = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
    await writeFile(input, preview)
    await assert.rejects(execute({ task: 'people.thumbnail', input, outputDir,
      params: { box: [0, 0, 1, 1], digest: '0'.repeat(64) }, signal: new AbortController().signal }), /Mismatched People preview/)
    assert.deepEqual(await readdir(outputDir), [])
    assert.deepEqual(await readFile(input), preview)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external thumbnail rejects an invalid face box', async () => {
  const { root, outputDir } = await workspace()
  try {
    const input = join(root, 'preview.png')
    await writeFile(input, await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer())
    await assert.rejects(
      execute({ task: 'people.thumbnail', input, outputDir, params: { box: [0.5, 0, 0.5, 1] }, signal: new AbortController().signal }),
      /Invalid face region/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external grouping proposes the reciprocal album merge', async () => {
  const { root, outputDir } = await workspace()
  try {
    const request = duplicateAlbums(true)
    const input = join(root, 'grouping.json')
    const result = await execute({
      task: 'people.grouping', input, outputDir, params: { request }, signal: new AbortController().signal,
    })
    assert.deepEqual(result, { scope: request.scope, pairing: { personId: LEFT, sourceId: RIGHT } })
    assert.deepEqual(await readdir(outputDir), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external grouping reports no proposal when evidence is incomplete', async () => {
  const { root, outputDir } = await workspace()
  try {
    const request = duplicateAlbums(false)
    const input = join(root, 'grouping.json')
    const proposal = await execute({ task: 'people.grouping', input, outputDir, params: { request }, signal: new AbortController().signal })
    assert.deepEqual(proposal, { scope: request.scope, pairing: null })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('grouping engine fails closed on any wrong dimension, norm, scope, version or duplicate ID', async () => {
  const { root, outputDir } = await workspace()
  const input = join(root, 'grouping.json')
  try {
    const invalid: ((request: GroupingRequest) => void)[] = [
      ({ input }) => { input.vectors[0]![1] = [1, 0] },
      ({ input }) => { input.vectors[0]![1] = faceVector(2) },
      ({ input }) => { input.vectors.push(input.vectors[0]!) },
      ({ book }) => { Object.values(book.faces)[0]!.space = 'a'.repeat(64) },
      ({ scope }) => { scope.policyVersion = 'wrong-policy' },
      ({ input }) => { input.active.push('not-in-book') },
    ]
    for (const edit of invalid) {
      const request = duplicateAlbums(true)
      edit(request)
      await assert.rejects(execute({ task: 'people.grouping', input, outputDir, params: { request }, signal: new AbortController().signal }), /Invalid People grouping evidence/)
    }
    assert.deepEqual(await readdir(outputDir), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external engine refuses an unknown task', async () => {
  const { root, outputDir } = await workspace()
  try {
    await assert.rejects(
      execute({ task: 'people.unknown', input: join(root, 'none'), outputDir, params: {}, signal: new AbortController().signal }),
      /Unsupported People remote task/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
