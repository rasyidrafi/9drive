import type { Frame } from '../src/modules/media-frames/types.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rankFrames } from '../src/modules/media-frames/frame-score.js'

const selectFrame = (frames: Frame[]) => rankFrames(frames)[0].frame

test('ranked samples expose reusable near-duplicate groups without encoding or changing the timeline', () => {
  const frames = [solid([255, 0, 0, 255], 0), solid([0, 255, 0, 255], 0.4), solid([255, 0, 0, 255], 0.8)]
  const ranked = rankFrames(frames)
  assert.equal(ranked.length, 3)
  assert.equal(new Set(ranked.map(x => x.group)).size, 2)
  assert.deepEqual(frames.map(x => x.time), [0, 0.4, 0.8])
})

type Color = [number, number, number, number]

function image(width: number, height: number, time: number, pixel: (x: number, y: number) => Color): Frame {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4
    const value = pixel(x, y)
    for (let c = 0; c < 4; c++) rgba[offset + c] = value[c]
  }
  return { rgba, width, height, time, timestampMs: Math.round(time * 4000) }
}

function solid(color: Color, time: number, width = 48, height = 32): Frame {
  return image(width, height, time, () => color)
}

// A coherent, colorful scene with broad shapes and edges rather than noise.
function scene(time: number, shift = 0, width = 48, height = 32): Frame {
  return image(width, height, time, (x, y) => {
    if (y < height / 3) return [65, 150, 220, 255]
    if (x >= width * 0.25 + shift && x < width * 0.6 + shift && y < height * 0.8) return [222, 94, 43, 255]
    return [48, 142, 72, 255]
  })
}

function shuffled<T>(items: T[], seed: number): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = seed % (i + 1)
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

test('validates candidates, bounds work, and returns the original frame without mutation', () => {
  assert.throws(() => selectFrame([]), RangeError)
  const good = scene(0.5)
  const copy = Buffer.from(good.rgba)
  const malformed = [
    { ...good, width: 0 }, { ...good, width: 385 }, { ...good, height: -1 },
    { ...good, rgba: Buffer.alloc(1) }, { ...good, time: NaN }, { ...good, time: 1.1 },
    { ...good, timestampMs: -1 }, { ...good, timestampMs: 0.5 },
  ]
  assert.throws(() => selectFrame(malformed), RangeError)
  assert.equal(selectFrame([...malformed, good]), good)
  assert.throws(() => selectFrame(Array.from({ length: 9 }, () => good)), RangeError)
  assert.deepEqual(good.rgba, copy)
})

test('black, white, transparent and faded openings do not beat a visible scene', () => {
  const openingBlack = solid([0, 0, 0, 255], 0)
  const openingWhite = solid([255, 255, 255, 255], 0.3)
  const openingClear = solid([255, 10, 99, 0], 0.5)
  const fade = image(48, 32, 0.7, (x, y) => x < 24 ? [2, 3, 4, 255] : [4, 5, 6, 255])
  const useful = scene(0.9)
  assert.equal(selectFrame([openingBlack, openingWhite, openingClear, fade, useful]), useful)
})

test('fully transparent RGB never affects selection, including during reduction', () => {
  function logo(hidden: Color, time: number): Frame {
    return image(192, 128, time, (x, y) => {
      if (x >= 55 && x < 138 && y >= 35 && y < 92) return [255, 255, 255, 255]
      return hidden
    })
  }
  const a = logo([0, 0, 0, 0], 0.3)
  const b = logo([255, 0, 155, 0], 0.3)
  const black = solid([0, 0, 0, 255], 0.5, 192, 128)
  // The logo's visible pixels are all white, but its silhouette against a
  // dark background is not empty; the all-black frame really is near-empty.
  assert.equal(selectFrame([black, a]), a)
  assert.equal(selectFrame([black, b]), b)
  const other = scene(0.7, 0, 192, 128)
  const first = selectFrame([a, black, other]) === a
  const second = selectFrame([b, black, other]) === b
  assert.equal(first, second)
})

test('black and white line art on transparency is not treated as a blank', () => {
  for (const channel of [0, 255]) {
    const logo = image(64, 64, 0.1, (x, y) => {
      if ((x >= 12 && x < 18 && y >= 10 && y < 54) || (x >= 12 && x < 50 && y >= 40 && y < 46)) {
        return [channel, channel, channel, 255]
      }
      return [255 - channel, 12, 240, 0]
    })
    const black = solid([0, 0, 0, 255], 0.5, 64, 64)
    assert.equal(selectFrame([black, logo]), logo)
  }
})

test('a dark scene with real detail is not rejected as a black frame', () => {
  const night = image(48, 32, 0.1, (x, y) => x < 24 && y < 16 ? [22, 22, 24, 255] : [3, 3, 4, 255])
  const blank = solid([0, 0, 0, 255], 0.5)
  assert.equal(selectFrame([blank, night]), night)
})

test('a small clear moving subject is not mistaken for an empty dark frame', () => {
  const subject = (time: number, start: number) => image(96, 96, time, (x, y) =>
    x >= start && x < start + 8 && y >= 40 && y < 48 ? [255, 255, 255, 255] : [0, 0, 0, 255])
  const darkGray = solid([17, 17, 17, 255], 0.5, 96, 96)
  const a = subject(0.1, 40), b = subject(0.9, 48)
  assert.equal(selectFrame([darkGray, a]), a)
  assert.ok([a, b].includes(selectFrame([darkGray, a, b])))
})

test('tiny, flat, and all-near-empty sequences succeed with deterministic ties', () => {
  const one = solid([0, 0, 0, 255], 0.7, 1, 1)
  assert.equal(selectFrame([one]), one)
  const earlier = solid([80, 120, 160, 255], 0.25, 1, 1)
  const later = solid([80, 120, 160, 255], 0.75, 1, 1)
  assert.equal(selectFrame([later, earlier]), earlier)
  assert.equal(selectFrame([earlier, later]), earlier)
  const decimalEarlier = solid([80, 120, 160, 255], 0.3, 1, 1)
  const decimalLater = solid([80, 120, 160, 255], 0.7, 1, 1)
  assert.equal(selectFrame([decimalLater, decimalEarlier]), decimalEarlier, 'symmetric decimal times tie at the midpoint')
  const sameTime = solid([80, 120, 160, 255], 0.25, 1, 1)
  assert.equal(selectFrame([sameTime, earlier]), sameTime, 'same time and score preserve decode order')
  const transparent = solid([12, 240, 100, 0], 0.5, 1, 1)
  const black = solid([0, 0, 0, 255], 0.1, 1, 1)
  assert.equal(selectFrame([transparent, black]), black, 'fallback prefers a visible frame to no visible pixels')
  const clears = [0, 0.2, 0.3, 0.4, 0.5, 0.8, 1].map(time => solid([123, 222, 1, 0], time, 1, 1))
  assert.equal(selectFrame([...clears, black]), black, 'many transparent samples cannot outvote a visible fallback')
})

test('different preview dimensions are measured within their own bounds', () => {
  const tiny = solid([0, 0, 0, 255], 0.5, 1, 1)
  const wide = scene(0.2, 0, 96, 32)
  const tall = scene(0.8, 0, 32, 96)
  const winner = selectFrame([tiny, wide, tall])
  assert.notEqual(winner, tiny)
  assert.equal(selectFrame([wide, tall, tiny]), winner)
  assert.equal(selectFrame([tall, tiny, wide]), winner)
  const thinVertical = scene(0.25, 0, 1, 30)
  const thinHorizontal = scene(0.75, 0, 30, 1)
  assert.ok([thinVertical, thinHorizontal].includes(selectFrame([thinVertical, thinHorizontal])))
})

test('coverage below two percent is ranked below viable content', () => {
  const nearlyTransparent = solid([200, 0, 0, 4], 0.5)
  const visible = solid([200, 0, 0, 255], 0.1)
  assert.equal(selectFrame([nearlyTransparent, visible]), visible)
  const below = solid([160, 60, 10, 5], 0.5)
  const above = solid([160, 60, 10, 6], 0.1)
  assert.equal(selectFrame([below, above]), above, '2% is measured from actual alpha, not a rounded binary mask')
})

test('transparent canvas margins are not cropped as letterbox bars', () => {
  const sparse = image(96, 96, 0.5, (x, y) => {
    if (x >= 42 && x < 54 && y >= 42 && y < 54) return x < 48 ? [255, 255, 255, 255] : [0, 0, 0, 255]
    return [22, 111, 222, 0]
  }) // 144/9216 = 1.56% coverage
  const visible = image(96, 96, 0.1, (x, y) =>
    x >= 16 && x < 80 && y >= 16 && y < 80 ? [255, 30, 30, 12] : [0, 0, 0, 0])
  // Weighted coverage is 64*64*12/(96*96*255) = 2.09%. Cropping the
  // common transparent margins would wrongly promote the sparse candidate.
  assert.equal(selectFrame([sparse, visible]), visible)
})

test('repeated opening cards do not swamp scenes covering the rest of the timeline', () => {
  function card(time: number): Frame {
    return image(48, 32, time, (x, y) =>
      x >= 9 && x < 39 && y >= 12 && y < 20 ? [215, 210, 200, 255] : [15, 15, 15, 255])
  }
  const frames = [card(0), card(0.1), card(0.2), card(0.3), scene(0.5), scene(0.7, 1), scene(0.9, -1)]
  const chosen = selectFrame(frames)
  assert.ok(frames.slice(4).includes(chosen), 'a repeated title card should not defeat recurring content')
  for (let seed = 1; seed <= 40; seed++) assert.equal(selectFrame(shuffled(frames, seed)), chosen)
})

test('permutation does not affect the winner when presentation times differ', () => {
  const frames = [solid([0, 0, 0, 255], 0), scene(0.1, -1), scene(0.3), scene(0.7, 1), solid([255, 255, 255, 255], 1)]
  const chosen = selectFrame(frames)
  for (let seed = 1; seed <= 40; seed++) assert.equal(selectFrame(shuffled(frames, seed)), chosen)
})

test('selection is deterministic under permutations and invisible RGB changes', () => {
  let state = 1901
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state >>> 24
  }
  for (let trial = 0; trial < 12; trial++) {
    const frames = Array.from({ length: 5 }, (_, i) => image(11 + i, 9 + i, i / 4, () => {
      const r = next(), g = next(), b = next(), sample = next()
      return [r, g, b, sample < 100 ? 0 : sample]
    }))
    const chosen = selectFrame(frames)
    for (let seed = 1; seed <= 8; seed++) assert.equal(selectFrame(shuffled(frames, seed)), chosen)
    const changed: Frame[] = frames.map(frame => {
      const rgba = Buffer.from(frame.rgba)
      for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 3] === 0) {
        rgba[i] = next(); rgba[i + 1] = next(); rgba[i + 2] = next()
      }
      return { ...frame, rgba }
    })
    assert.equal(changed.indexOf(selectFrame(changed)), frames.indexOf(chosen))
  }
})

test('stable opposing letterbox bars do not change which content is selected', () => {
  const plain = [scene(0.1, -1, 24, 16), scene(0.5, 0, 24, 16), scene(0.9, 1, 24, 16)]
  const padded = plain.map(frame => image(24, 24, frame.time, (x, y) => {
    if (y < 4 || y >= 20) return [0, 0, 0, 255]
    const i = ((y - 4) * 24 + x) * 4
    return [frame.rgba[i], frame.rgba[i + 1], frame.rgba[i + 2], frame.rgba[i + 3]]
  }))
  assert.equal(padded.indexOf(selectFrame(padded)), plain.indexOf(selectFrame(plain)))
})

test('uncorrelated pixel noise does not automatically beat a coherent scene', () => {
  let state = 21
  const noise = image(96, 96, 0.5, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const v = state >>> 24
    return [v, v, v, 255]
  })
  const coherent = [scene(0.1, 0, 96, 96), scene(0.3, 1, 96, 96), scene(0.7, -1, 96, 96)]
  assert.ok(coherent.includes(selectFrame([...coherent, noise])))
})
