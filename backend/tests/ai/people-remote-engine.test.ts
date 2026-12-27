import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { execute, PROPOSAL_FILE, THUMBNAIL_FILE } from '../../src/modules/ai/people-remote-engine.js'
import type { Book, Face, Person } from '../../src/modules/ai/people/types.js'

const LEFT = '11111111-1111-4111-8111-111111111111'
const RIGHT = '22222222-2222-4222-8222-222222222222'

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

function duplicateAlbums(): { book: Book; vectors: [string, number[]][]; active: string[] } {
  const faces = [member(1, LEFT), member(2, LEFT), member(3, RIGHT), member(4, RIGHT)]
  const book: Book = {
    people: { [LEFT]: person(LEFT), [RIGHT]: person(RIGHT) },
    faces: Object.fromEntries(faces.map((face) => [face.id, face])),
  }
  return {
    book,
    vectors: faces.map((face) => [face.id, [1, 0]] as [string, number[]]),
    active: faces.map((face) => face.id),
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
    }).png().toBuffer()
    const input = join(root, 'preview.png')
    await writeFile(input, preview)
    const result = await execute({
      task: 'people.thumbnail',
      input,
      outputDir,
      params: { box: [0, 0, 0.5, 0.5] },
      signal: new AbortController().signal,
    })
    assert.equal(result['file'], THUMBNAIL_FILE)
    const rendered = await readFile(join(outputDir, THUMBNAIL_FILE))
    const metadata = await sharp(rendered).metadata()
    assert.equal(metadata.format, 'webp')
    assert.ok((metadata.width ?? 0) <= 192)
    assert.ok((metadata.height ?? 0) <= 192)
    assert.equal(result['bytes'], rendered.length)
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
    const { book, vectors, active } = duplicateAlbums()
    const input = join(root, 'grouping.json')
    await writeFile(input, JSON.stringify({
      book,
      input: { target: RIGHT, vectors, active, complete: true },
    }))
    const result = await execute({
      task: 'people.grouping', input, outputDir, params: {}, signal: new AbortController().signal,
    })
    assert.equal(result['file'], PROPOSAL_FILE)
    const proposal: unknown = JSON.parse(await readFile(join(outputDir, PROPOSAL_FILE), 'utf8'))
    assert.deepEqual(proposal, { personId: LEFT, sourceId: RIGHT })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external grouping reports no proposal when evidence is incomplete', async () => {
  const { root, outputDir } = await workspace()
  try {
    const { book, vectors, active } = duplicateAlbums()
    const input = join(root, 'grouping.json')
    await writeFile(input, JSON.stringify({
      book,
      input: { target: RIGHT, vectors, active, complete: false },
    }))
    await execute({ task: 'people.grouping', input, outputDir, params: {}, signal: new AbortController().signal })
    const proposal: unknown = JSON.parse(await readFile(join(outputDir, PROPOSAL_FILE), 'utf8'))
    assert.equal(proposal, null)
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
