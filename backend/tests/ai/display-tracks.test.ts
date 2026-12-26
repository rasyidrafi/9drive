import assert from 'node:assert/strict'
import test from 'node:test'
import { displayTracks } from '../../src/modules/ai/display-tracks.js'

function sample(frameIndex: number, x = 0) {
  const box: [number, number, number, number] = [x, 0, x + 0.4, 0.4]
  return { frameIndex, box }
}

test('adjacent moving faces can share a display track without changing stored representatives', () => {
  const faces = [3, 1, 0, 2].map(frame => ({
    ...sample(frame, frame * 0.08), vector: frame % 2 ? [0.9, 0.43] : [1, 0],
  }))
  const original = structuredClone(faces)
  const tracks = displayTracks(faces)
  assert.equal(tracks.size, 4)
  assert.equal(new Set(tracks.values()).size, 1)
  assert.deepEqual(faces, original)
})

test('rejects ambiguous, visually unrelated, distant and non-adjacent matches', () => {
  const face = { ...sample(0), vector: [1, 0] }
  const next = { ...sample(1), vector: [1, 0] }
  assert.equal(displayTracks([face, next, { ...next }]).size, 0)
  assert.equal(displayTracks([face, { ...next, vector: [0, 1] }]).size, 0)
  assert.equal(displayTracks([face, { ...next, ...sample(1, 0.5) }]).size, 0)
  assert.equal(displayTracks([face, { ...next, frameIndex: 2 }]).size, 0)
})

test('object tracks require matching labels and disjoint observations across the entire chain', () => {
  const first = { ...sample(0), label: 'cat', observations: [sample(0), sample(3)] }
  const second = { ...sample(1), label: 'cat' }
  const third = { ...sample(2), label: 'cat', observations: [sample(2), sample(3)] }
  assert.equal(displayTracks([first, { ...second, label: 'dog' }]).size, 0)
  const tracks = displayTracks([first, second, third])
  assert.equal(tracks.size, 2)
  assert.equal(tracks.get(first), tracks.get(second))
  assert.equal(tracks.has(third), false)
})
