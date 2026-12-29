import { onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { loadProfileCatalog, withProfileId } from '../../src/modules/ai/profile-catalog.js'
import type { ProfileDescriptor } from '../../src/modules/ai/profile-spec.js'
import { profileSpace } from '../../src/modules/ai/vector/points.js'
import type { CurrentSource } from '../../src/modules/ai/vector-source.js'
import type { Space, Store } from '../../src/modules/ai/vector/types.js'

const common = {
  modelRevision: 'V1', photo: true, video: false, metric: 'cosine', sampling: 'single-v1', maxFrames: 1,
  adapter: 'external', peoplePolicy: null, releaseLock: null,
  artifacts: [{ key: 'test-weights', sha256: '1'.repeat(64) }],
} as const

const image: ProfileDescriptor = {
  ...common, modelId: 'org/test-vector', label: 'Test vector', task: 'image.embedding', dimension: 2,
  contract: 'image-vector-v1', rendition: 'preview-384', norm: 'nonzero', maxFaces: 0,
}
const face: ProfileDescriptor = {
  ...common, modelId: 'org/test-face-a', label: 'Test face A', task: 'face.analysis', dimension: 512,
  contract: 'face-tracks-v1', rendition: 'preview-1536', norm: 'l2', maxFaces: 16,
}
const secondFace = { ...face, modelId: 'org/test-face-s', label: 'Test face S' } satisfies ProfileDescriptor
const shortFace = { ...face, modelId: 'org/test-face-x', label: 'Test face X', dimension: 256 } satisfies ProfileDescriptor

function spaceFor(descriptor: ProfileDescriptor) {
  const space = profileSpace(withProfileId(descriptor))
  assert.ok(space)
  return space
}

export const imageSpace = spaceFor(image)
export const faceSpace = spaceFor(face)
export const secondFaceSpace = spaceFor(secondFace)
export const shortFaceSpace = spaceFor(shortFace)

export async function loadVectorCatalog() {
  process.env.AI_PROFILES = JSON.stringify([image, face, secondFace, shortFace])
  await loadProfileCatalog()
}

export function sourceFor(space: Space, overrides: Partial<CurrentSource> = {}): CurrentSource {
  const { profileId, task, modelId, modelRevision, collection: indexCollection } = space
  return {
    id: 'result-ref', userId: 'owner-1', fileId: 'file-ref', profileId, task, modelId, modelRevision,
    result: task === 'face.analysis' ? { faces: [] } : { vector: [3, 4] },
    ...(task === 'face.analysis' ? { frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }] } : {}),
    completedAt: new Date('2026-01-01T00:00:00.000Z'), scopeEpoch: 1, indexCollection,
    ...overrides,
  }
}

export function fakeStore(overrides: Partial<Store> = {}): Store {
  return {
    async healthy() { return true },
    async inspect() { return { state: 'ready', points: 1 } },
    async ensure() {},
    async replace() {},
    async remove() {},
    async search() { return [] },
    async count() { return 1 },
    async contains() { return true },
    ...overrides,
  }
}

export function substitute(target: object, patch: Record<string, unknown>) {
  for (const [key, value] of Object.entries(patch)) {
    const original: unknown = Reflect.get(target, key)
    Reflect.set(target, key, value)
    onTestFinished(() => { Reflect.set(target, key, original) })
  }
}
