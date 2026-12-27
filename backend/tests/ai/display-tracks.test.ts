import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { displayTracks as projectTracks } from '../../src/modules/ai/display-tracks.js'
import { faceVector } from './face-fixture.js'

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

test('face display preserves worker tracks, including a representative with lower detector score', () => {
  const representative = sample(0)
  const faces = [
    { ...representative, vector: faceVector(1), observations: [sample(1, 0.08), representative] },
    { ...sample(2, 0.16), vector: faceVector(1) },
  ]
  const original = structuredClone(faces)
  const tracks = displayTracks(faces)
  assert.equal(tracks.length, 2)
  assert.deepEqual(tracks[0]?.frames.map(row => row.frameIndex), [0, 1])
  assert.deepEqual(tracks[0]?.box.box, representative.box)
  assert.equal(tracks[0]?.box.score, representative.score)
  assert.equal(tracks[0]?.isFace, true)
  assert.deepEqual(tracks[0]?.frames.map(row => row.timestampMs), [0, 120])
  assert.deepEqual(tracks[0]?.frames[1]?.box, sample(1, 0.08).box)
  assert.deepEqual(faces, original)
})

test('object tracks require matching labels and disjoint observations across the entire chain', () => {
  const first = { ...sample(0), label: 'cat', observations: [sample(0), sample(3)] }
  const second = { ...sample(1), label: 'cat' }
  const third = { ...sample(2), label: 'cat', observations: [sample(2), sample(3)] }
  assert.equal(displayTracks([first, { ...second, label: 'dog' }]).length, 2)
  const tracks = displayTracks([first, second, third])
  assert.deepEqual(tracks.map(track => track.frames.map(row => row.frameIndex)), [[0, 1, 3], [2, 3]])
})
