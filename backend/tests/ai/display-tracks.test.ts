import assert from 'node:assert/strict'
import test from 'node:test'
import { displayTracks as projectTracks } from '../../src/modules/ai/display-tracks.js'

function displayTracks(regions: Parameters<typeof projectTracks>[0]) {
  const result = projectTracks(regions, [0, 120, 330, 880].map(timestampMs => ({ timestampMs })))
  assert.ok(result)
  return result
}

test('never guesses a timestamp for an unissued sample', () => {
  assert.equal(projectTracks([{ ...sample(1), label: 'dog' }], [{ timestampMs: 0 }]), null)
})

function sample(frameIndex: number, x = 0) {
  const box: [number, number, number, number] = [x, 0, x + 0.4, 0.4]
  return { frameIndex, box, score: 0.6 + frameIndex / 10 }
}

test('adjacent moving faces can share a display track without changing stored representatives', () => {
  const faces = [3, 1, 0, 2].map(frame => ({
    ...sample(frame, frame * 0.08), vector: frame % 2 ? [0.9, 0.43] : [1, 0],
  }))
  const original = structuredClone(faces)
  const tracks = displayTracks(faces)
  assert.equal(tracks.length, 1)
  assert.deepEqual(tracks[0]?.frames.map(row => row.frameIndex), [0, 1, 2, 3])
  assert.deepEqual(tracks[0]?.box.box, sample(3, 0.24).box)
  assert.equal(tracks[0]?.isFace, true)
  assert.deepEqual(tracks[0]?.frames.map(row => row.timestampMs), [0, 120, 330, 880])
  assert.deepEqual(tracks[0]?.frames[1]?.box, sample(1, 0.08).box)
  assert.deepEqual(faces, original)
})

test('rejects ambiguous, visually unrelated, distant and non-adjacent matches', () => {
  const face = { ...sample(0), vector: [1, 0] }
  const next = { ...sample(1), vector: [1, 0] }
  assert.equal(displayTracks([face, next, { ...next }]).length, 3)
  assert.equal(displayTracks([face, { ...next, vector: [0, 1] }]).length, 2)
  assert.equal(displayTracks([face, { ...next, ...sample(1, 0.5) }]).length, 2)
  assert.equal(displayTracks([face, { ...next, frameIndex: 2 }]).length, 2)
})

test('object tracks require matching labels and disjoint observations across the entire chain', () => {
  const first = { ...sample(0), label: 'cat', observations: [sample(0), sample(3)] }
  const second = { ...sample(1), label: 'cat' }
  const third = { ...sample(2), label: 'cat', observations: [sample(2), sample(3)] }
  assert.equal(displayTracks([first, { ...second, label: 'dog' }]).length, 2)
  const tracks = displayTracks([first, second, third])
  assert.deepEqual(tracks.map(track => track.frames.map(row => row.frameIndex)), [[0, 1, 3], [2, 3]])
})
