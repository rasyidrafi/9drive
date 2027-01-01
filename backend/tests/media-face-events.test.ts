import { test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  analyzeLocalFaceChange,
  areFaceDescriptorsSimilar,
  compareFaceDescriptors,
  createFaceEventDetector,
  describeFaceFrame,
  FACE_CHROMA_HISTOGRAM_BINS,
  FACE_EVENT_THRESHOLDS,
  FACE_GRID_COLUMNS,
  FACE_GRID_ROWS,
  FACE_LUMA_HISTOGRAM_BINS,
  FACE_LUMA_MAX_PIXELS,
  FACE_MAX_EVENTS,
  FACE_MAX_SEGMENTS,
  FACE_TILE_COUNT,
  isUsableFaceDescriptor,
  releaseFaceEventThreshold,
  type FaceDescriptor,
  type FaceDescriptorSource,
} from '../src/modules/media-frames/face-events.js'

type Rgb = readonly [number, number, number]
const BACKGROUND: Rgb = [112, 112, 112]
const WIDTH = 96
const HEIGHT = 54

function makeFrame({
  width = WIDTH,
  height = HEIGHT,
  pixel,
}: {
  width?: number
  height?: number
  pixel: (x: number, y: number) => readonly [number, number, number, number]
}): FaceDescriptorSource {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [red, green, blue, alpha] = pixel(x, y)
      const offset = (y * width + x) * 4
      rgba[offset] = red
      rgba[offset + 1] = green
      rgba[offset + 2] = blue
      rgba[offset + 3] = alpha
    }
  }
  return { rgba, width, height }
}

function solidFrame(color: Rgb, width = WIDTH, height = HEIGHT): FaceDescriptorSource {
  return makeFrame({
    width,
    height,
    pixel: () => [color[0], color[1], color[2], 255],
  })
}

function checkerFrame({
  colorA,
  colorB,
  size = 4,
  width = WIDTH,
  height = HEIGHT,
  phase = 0,
}: {
  colorA: Rgb
  colorB: Rgb
  size?: number
  width?: number
  height?: number
  phase?: number
}): FaceDescriptorSource {
  return makeFrame({
    width,
    height,
    pixel: (x, y) => {
      const even =
        ((Math.floor((x + phase) / size) + Math.floor((y + phase) / size)) & 1) === 0
      const color = even ? colorA : colorB
      return [color[0], color[1], color[2], 255]
    },
  })
}

function tileIndexOf(x: number, y: number, width = WIDTH, height = HEIGHT): number {
  const column = Math.min(FACE_GRID_COLUMNS - 1, Math.floor((x * FACE_GRID_COLUMNS) / width))
  const row = Math.min(FACE_GRID_ROWS - 1, Math.floor((y * FACE_GRID_ROWS) / height))
  return row * FACE_GRID_COLUMNS + column
}

function localPanelFrame({
  tiles,
  colorA,
  colorB,
  base = BACKGROUND,
  size = 1,
}: {
  tiles: readonly number[]
  colorA: Rgb
  colorB: Rgb
  base?: Rgb
  size?: number
}): FaceDescriptorSource {
  const wanted = new Set(tiles)
  return makeFrame({
    pixel: (x, y) => {
      if (!wanted.has(tileIndexOf(x, y))) return [base[0], base[1], base[2], 255]
      const even = (Math.floor(x / size) + Math.floor(y / size)) % 2 === 0
      const color = even ? colorA : colorB
      return [color[0], color[1], color[2], 255]
    },
  })
}

function sceneFrame(index: number): FaceDescriptorSource {
  const colors: readonly [Rgb, Rgb][] = [
    [[30, 60, 140], [210, 85, 45]],
    [[20, 150, 190], [235, 205, 35]],
    [[40, 208, 90], [80, 60, 220]],
    [[240, 150, 30], [180, 60, 120]],
    [[250, 250, 250], [10, 10, 10]],
    [[128, 0, 128], [20, 200, 200]],
  ]
  const pair = colors[index % colors.length] ?? colors[0]
  assert.ok(pair)
  return checkerFrame({
    colorA: pair[0],
    colorB: pair[1],
    size: 4,
    phase: index % 3,
  })
}

function describe(source: FaceDescriptorSource): FaceDescriptor {
  return describeFaceFrame(source)
}

function withQuality(descriptor: FaceDescriptor, quality: number): FaceDescriptor {
  return Object.freeze({ ...descriptor, quality })
}

function observeAt({
  detector,
  descriptor,
  timestampMs,
  ordinal,
  regionId,
  gap,
  durationMs,
}: {
  detector: ReturnType<typeof createFaceEventDetector>
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  regionId?: string
  gap?: boolean
  durationMs?: number
}) {
  return detector.observe({
    descriptor,
    timestampMs,
    ordinal,
    regionId,
    gap,
    durationMs,
  })
}

test('descriptor is aspect-aware, bounded and exposes immutable 12x8 tile metadata', () => {
  const wide = describe(solidFrame([128, 128, 128], 160, 90))
  const portrait = describe(solidFrame([128, 128, 128], 90, 160))
  const square = describe(solidFrame([128, 128, 128], 100, 100))
  assert.deepEqual([wide.lumaWidth, wide.lumaHeight], [96, 54])
  assert.deepEqual([portrait.lumaWidth, portrait.lumaHeight], [54, 96])
  assert.deepEqual([square.lumaWidth, square.lumaHeight], [72, 72])
  for (const descriptor of [wide, portrait, square]) {
    assert.ok(descriptor.lumaWidth * descriptor.lumaHeight <= FACE_LUMA_MAX_PIXELS)
    assert.equal(descriptor.luma.length, descriptor.lumaWidth * descriptor.lumaHeight)
    assert.equal(descriptor.alpha.length, descriptor.lumaWidth * descriptor.lumaHeight)
    assert.equal(descriptor.tileLuma.length, FACE_TILE_COUNT)
    assert.equal(descriptor.tileAlpha.length, FACE_TILE_COUNT)
    assert.equal(descriptor.tileTexture.length, FACE_TILE_COUNT)
    assert.equal(descriptor.chroma.length, FACE_TILE_COUNT * 2)
    assert.equal(descriptor.lumaHistogram.length, FACE_LUMA_HISTOGRAM_BINS)
    assert.equal(descriptor.chromaHistogram.length, FACE_CHROMA_HISTOGRAM_BINS)
    assert.equal(Object.isFrozen(descriptor), true)
    assert.equal(descriptor.version, 1)
  }
  assert.ok(wide.aspectRatio > 1.7 && wide.aspectRatio < 1.85)
  assert.ok(portrait.aspectRatio < 0.6)
  assert.equal(square.aspectRatio, 1)
})

test('descriptor is alpha-aware and ignores transparent pixels in visible statistics', () => {
  const transparent = describe(
    makeFrame({
      pixel: () => [0, 0, 0, 0],
    }),
  )
  assert.equal(transparent.visible, false)
  assert.equal(transparent.alphaCoverage, 0)
  assert.equal(isUsableFaceDescriptor(transparent), false)
  assert.equal(
    transparent.lumaHistogram.reduce((sum, count) => sum + count, 0),
    0,
  )

  const redPatch = makeFrame({
    pixel: (x) => (x < 48 ? [255, 0, 0, 255] : [0, 0, 0, 0]),
  })
  const blackPatch = makeFrame({
    pixel: (x) => (x < 48 ? [255, 0, 0, 255] : [0, 0, 0, 255]),
  })
  const transparentDescriptor = describe(redPatch)
  const blackDescriptor = describe(blackPatch)
  assert.ok(transparentDescriptor.alphaCoverage > 0.45 && transparentDescriptor.alphaCoverage < 0.55)
  assert.equal(blackDescriptor.alphaCoverage, 1)
  assert.ok(transparentDescriptor.meanLuma > 40)
  assert.ok(blackDescriptor.meanLuma < transparentDescriptor.meanLuma)
  const difference = compareFaceDescriptors(transparentDescriptor, blackDescriptor)
  assert.ok(difference.alphaDifference > 100)
  assert.ok(difference.meanAbsoluteDifference > 100)
})

test('descriptor captures coarse chroma, histogram, texture and quality without byte wrap', () => {
  const red = describe(solidFrame([255, 0, 0]))
  const blue = describe(solidFrame([0, 0, 255]))
  const flat = describe(solidFrame([128, 128, 128]))
  const textured = describe(
    checkerFrame({
      colorA: [108, 108, 108],
      colorB: [148, 148, 148],
      size: 1,
    }),
  )
  assert.ok(red.meanLuma > blue.meanLuma)
  // WHY: Saturated red Cr and saturated blue Cb must clamp at 255, not wrap to 0.
  assert.equal(red.chroma[1], 255)
  assert.equal(blue.chroma[0], 255)
  assert.ok(red.chromaHistogram.reduce((sum, count) => sum + count, 0) > 0)
  assert.ok(blue.chromaHistogram.reduce((sum, count) => sum + count, 0) > 0)
  const redBlue = compareFaceDescriptors(red, blue)
  assert.ok(redBlue.chromaDifference > 50)
  assert.ok(redBlue.chromaHistogramDistance > 0.5)
  assert.equal(flat.texture, 0)
  assert.ok(textured.texture > 20)
  assert.ok(textured.quality > flat.quality)
  assert.ok(flat.quality > 0.5)
  assert.ok(textured.lumaHistogram.reduce((sum, count) => sum + count, 0) > 0)
})

test('descriptor validates sources, thresholds and observation boundaries', () => {
  assert.throws(() => describe(solidFrame([128, 128, 128], 0, 10)), RangeError)
  assert.throws(
    () => describe({ rgba: new Uint8Array(10), width: 2, height: 2 }),
    RangeError,
  )
  assert.throws(
    () =>
      describe({
        rgba: 'not-pixels' as unknown as Uint8Array,
        width: 2,
        height: 2,
      }),
    TypeError,
  )
  assert.throws(() => createFaceEventDetector({ maxEvents: 65 }), RangeError)
  assert.throws(() => createFaceEventDetector({ maxSegments: 9 }), RangeError)
  assert.throws(
    () => createFaceEventDetector({ thresholds: { hysteresisRatio: 1.2 } }),
    RangeError,
  )
  const descriptor = describe(solidFrame([128, 128, 128]))
  const detector = createFaceEventDetector()
  assert.throws(
    () => detector.observe({ descriptor, timestampMs: -1, ordinal: 0 }),
    RangeError,
  )
  assert.throws(
    () => detector.observe({ descriptor, timestampMs: 0, ordinal: 1.5 }),
    RangeError,
  )
  assert.throws(
    () => detector.observe({ descriptor, timestampMs: 0, ordinal: 0, durationMs: -1 }),
    RangeError,
  )
})

test('comparison separates global change, compensated change and histogram corroboration', () => {
  const base = describe(solidFrame([128, 128, 128]))
  const identical = compareFaceDescriptors(base, base)
  assert.equal(identical.meanAbsoluteDifference, 0)
  assert.equal(identical.compensatedMeanAbsoluteDifference, 0)
  assert.equal(identical.changedTileFraction, 0)
  assert.equal(identical.histogramDistance, 0)

  const brighter = describe(solidFrame([158, 158, 158]))
  const lightShift = compareFaceDescriptors(base, brighter)
  assert.equal(lightShift.medianLumaShift, 30)
  assert.equal(lightShift.meanLumaShift, 30)
  assert.equal(lightShift.meanAbsoluteDifference, 30)
  assert.equal(lightShift.compensatedMeanAbsoluteDifference, 0)
  assert.ok(lightShift.histogramDistance > 0.5)

  const left = describe(sceneFrame(0))
  const right = describe(sceneFrame(1))
  const cut = compareFaceDescriptors(left, right)
  assert.ok(cut.compensatedMeanAbsoluteDifference >= FACE_EVENT_THRESHOLDS.sceneCutCompensatedMad)
  assert.ok(cut.changedTileFraction >= FACE_EVENT_THRESHOLDS.sceneCutChangedTileFraction)
  assert.ok(cut.histogramDistance >= FACE_EVENT_THRESHOLDS.sceneCutHistogramDistance)
})

test('local analysis distinguishes textured strong, flat adjacent and single flat changes', () => {
  const background = describe(solidFrame(BACKGROUND))
  const strong = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [190, 190, 190],
      colorB: [230, 230, 230],
    }),
  )
  const strongEntry = analyzeLocalFaceChange({ previous: background, current: strong })
  assert.equal(strongEntry.evidence, true)
  assert.equal(strongEntry.decisive, true)
  assert.equal(strongEntry.direction, 'entry')
  assert.equal(strongEntry.strongTileCount, 1)
  assert.deepEqual([...strongEntry.changedTiles], [40])
  const strongExit = analyzeLocalFaceChange({ previous: strong, current: background })
  assert.equal(strongExit.evidence, true)
  assert.equal(strongExit.decisive, true)
  assert.equal(strongExit.direction, 'exit')

  const weak = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [122, 122, 122],
      colorB: [144, 144, 144],
    }),
  )
  const weakEntry = analyzeLocalFaceChange({ previous: background, current: weak })
  assert.equal(weakEntry.evidence, true)
  assert.equal(weakEntry.decisive, false)
  assert.equal(weakEntry.largestCluster, 2)

  const flatCluster = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [131, 131, 131],
      colorB: [131, 131, 131],
    }),
  )
  const flatClusterEntry = analyzeLocalFaceChange({
    previous: background,
    current: flatCluster,
  })
  assert.equal(flatClusterEntry.evidence, true)
  assert.equal(flatClusterEntry.decisive, false)

  const singleFlat = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [200, 200, 200],
      colorB: [200, 200, 200],
    }),
  )
  const singleFlatEntry = analyzeLocalFaceChange({
    previous: background,
    current: singleFlat,
  })
  assert.equal(singleFlatEntry.evidence, false)
})

test('fully transparent or negligible opaque observations cannot create cuts or false ABA', () => {
  const visible = describe(solidFrame([128, 128, 128]))
  const transparent = describe(
    makeFrame({
      pixel: () => [0, 0, 0, 0],
    }),
  )
  const tiny = describe(
    makeFrame({
      pixel: (x, y) => (x === 0 && y === 0 ? [255, 255, 255, 255] : [0, 0, 0, 0]),
    }),
  )
  assert.equal(isUsableFaceDescriptor(visible), true)
  assert.equal(isUsableFaceDescriptor(transparent), false)
  assert.equal(isUsableFaceDescriptor(tiny), false)

  const detector = createFaceEventDetector()
  const decisions = [visible, transparent, tiny, visible].map((descriptor, index) =>
    detector.observe({ descriptor, timestampMs: index * 100, ordinal: index }),
  )
  assert.equal(decisions[0]?.event?.kind, 'opening')
  assert.equal(decisions[1]?.promote, false)
  assert.equal(decisions[1]?.reason, 'unusable-frame')
  assert.equal(decisions[2]?.promote, false)
  assert.equal(decisions[2]?.reason, 'unusable-frame')
  assert.equal(detector.events.length, 1)
  assert.equal(detector.metadata.abaEventCount, 0)
  assert.equal(detector.metadata.cutEventCount, 0)

  const transparentDescriptor = describe(
    makeFrame({
      pixel: () => [0, 0, 0, 0],
    }),
  )
  const largeForeground = describe(
    makeFrame({
      pixel: (x, y) => {
        if (x < 48 || y < 27) return [0, 0, 0, 0]
        const even = (x + y) % 2 === 0
        const value = even ? 220 : 180
        return [value, value, value, 255]
      },
    }),
  )
  assert.ok(largeForeground.alphaCoverage > 0.2)
  assert.equal(isUsableFaceDescriptor(largeForeground), true)
  const entry = analyzeLocalFaceChange({
    previous: transparentDescriptor,
    current: largeForeground,
  })
  assert.equal(entry.evidence, true)
  assert.equal(entry.direction, 'entry')
  const exit = analyzeLocalFaceChange({
    previous: largeForeground,
    current: transparentDescriptor,
  })
  assert.equal(exit.evidence, true)
  assert.equal(exit.direction, 'exit')

  const darkBackground = describe(solidFrame([30, 30, 30]))
  const largePanel = describe(
    localPanelFrame({
      tiles: [26, 27, 38, 39],
      colorA: [190, 190, 190],
      colorB: [240, 240, 240],
      base: [30, 30, 30],
    }),
  )
  const entryDetector = createFaceEventDetector()
  entryDetector.observe({ descriptor: darkBackground, timestampMs: 0, ordinal: 0 })
  const entered = entryDetector.observe({
    descriptor: largePanel,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(entered.event?.kind, 'local-entry')
  const exitDetector = createFaceEventDetector()
  exitDetector.observe({ descriptor: largePanel, timestampMs: 0, ordinal: 0 })
  const exited = exitDetector.observe({
    descriptor: darkBackground,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(exited.event?.kind, 'local-exit')
})

test('opening is promoted once and a static no-fill clip stays one event and one segment', () => {
  const detector = createFaceEventDetector()
  const descriptor = describe(solidFrame(BACKGROUND))
  const opening = detector.observe({ descriptor, timestampMs: 0, ordinal: 0 })
  assert.equal(opening.action, 'promote')
  assert.equal(opening.promote, true)
  assert.equal(opening.event?.kind, 'opening')
  for (let index = 1; index < 100; index++) {
    const decision = detector.observe({
      descriptor,
      timestampMs: index * 500,
      ordinal: index,
    })
    assert.equal(decision.promote, false)
    assert.equal(decision.event, null)
  }
  assert.equal(detector.events.length, 1)
  assert.equal(detector.metadata.usefulEventCount, 1)
  assert.equal(detector.segments.length, 1)
  assert.equal(detector.metadata.segmentCount, 1)
  assert.equal(detector.currentState?.stateId, 1)
})

test('quality upgrade stays in the same state and does not count as a useful event', () => {
  const detector = createFaceEventDetector()
  const flat = describe(solidFrame([128, 128, 128]))
  const subtlyTextured = describe(
    checkerFrame({
      colorA: [125, 125, 125],
      colorB: [131, 131, 131],
      size: 1,
    }),
  )
  assert.ok(subtlyTextured.quality > flat.quality + 0.02)
  assert.equal(areFaceDescriptorsSimilar({ left: flat, right: subtlyTextured }), true)
  detector.observe({ descriptor: flat, timestampMs: 0, ordinal: 0 })
  const upgrade = detector.observe({
    descriptor: subtlyTextured,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(upgrade.promote, true)
  assert.equal(upgrade.event?.kind, 'quality-upgrade')
  assert.equal(upgrade.event?.stateId, 1)
  assert.equal(upgrade.reason, 'quality-upgrade')
  assert.equal(detector.events.length, 2)
  assert.equal(detector.metadata.usefulEventCount, 1)
  assert.equal(detector.segments.length, 1)
})

test('corroborated scene cuts fire while a histogram-identical rearrangement does not', () => {
  const detector = createFaceEventDetector()
  const first = describe(sceneFrame(0))
  const second = describe(sceneFrame(1))
  detector.observe({ descriptor: first, timestampMs: 0, ordinal: 0 })
  const cut = detector.observe({ descriptor: second, timestampMs: 100, ordinal: 1 })
  assert.equal(cut.event?.kind, 'scene-cut')
  assert.equal(cut.event?.cut, true)
  assert.equal(cut.promote, true)
  assert.equal(detector.metadata.cutEventCount, 1)

  const rearrangementA = describe(
    makeFrame({
      pixel: (x, y) => {
        const topLeft = x < 48 && y < 27
        const bottomRight = x >= 48 && y >= 27
        const white = topLeft || bottomRight
        return white ? [255, 255, 255, 255] : [0, 0, 0, 255]
      },
    }),
  )
  const rearrangementB = describe(
    makeFrame({
      pixel: (x, y) => {
        const topLeft = x < 48 && y < 27
        const bottomRight = x >= 48 && y >= 27
        const white = topLeft || bottomRight
        return white ? [0, 0, 0, 255] : [255, 255, 255, 255]
      },
    }),
  )
  const difference = compareFaceDescriptors(rearrangementA, rearrangementB)
  assert.equal(difference.histogramDistance, 0)
  assert.ok(difference.changedTileFraction >= 0.55)
  assert.ok(difference.compensatedMeanAbsoluteDifference >= 30)
  const rearrangementDetector = createFaceEventDetector()
  rearrangementDetector.observe({
    descriptor: rearrangementA,
    timestampMs: 0,
    ordinal: 0,
  })
  const firstView = rearrangementDetector.observe({
    descriptor: rearrangementB,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.notEqual(firstView.event?.kind, 'scene-cut')
  const secondView = rearrangementDetector.observe({
    descriptor: rearrangementB,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.notEqual(secondView.event?.kind, 'scene-cut')
})

test('textured local entry is decisive when strong and requires persistence when weak', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const strong = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [190, 190, 190],
      colorB: [230, 230, 230],
    }),
  )
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  const strongDecision = detector.observe({
    descriptor: strong,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(strongDecision.promote, true)
  assert.equal(strongDecision.event?.kind, 'local-entry')
  assert.equal(strongDecision.event?.decisive, true)

  const weakDetector = createFaceEventDetector()
  const weak = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [122, 122, 122],
      colorB: [144, 144, 144],
    }),
  )
  weakDetector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  const pending = weakDetector.observe({
    descriptor: weak,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(pending.promote, false)
  assert.equal(pending.action, 'pending')
  assert.equal(pending.pending, 'local')
  const persisted = weakDetector.observe({
    descriptor: weak,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(persisted.promote, true)
  assert.equal(persisted.event?.kind, 'local-entry')
  assert.equal(persisted.event?.decisive, false)

  const singleFlatDetector = createFaceEventDetector()
  const singleFlat = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [200, 200, 200],
      colorB: [200, 200, 200],
    }),
  )
  singleFlatDetector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  const singleFlatDecision = singleFlatDetector.observe({
    descriptor: singleFlat,
    timestampMs: 100,
    ordinal: 1,
  })
  assert.equal(singleFlatDecision.event, null)
  assert.equal(singleFlatDetector.events.length, 1)
})

test('persistent adjacent flat +19 tiles succeed while one observation stays pending', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const flatPanel = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [131, 131, 131],
      colorB: [131, 131, 131],
    }),
  )
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  const first = detector.observe({ descriptor: flatPanel, timestampMs: 100, ordinal: 1 })
  assert.equal(first.promote, false)
  assert.equal(first.pending, 'local')
  const second = detector.observe({ descriptor: flatPanel, timestampMs: 200, ordinal: 2 })
  assert.equal(second.promote, true)
  assert.equal(second.event?.kind, 'local-change')
})

test('local pending requires spatial overlap and compatible direction across hysteresis', () => {
  const background = describe(solidFrame(BACKGROUND))
  const strongPanel = (tiles: readonly number[], level: number) =>
    describe(
      localPanelFrame({
        tiles,
        colorA: [level, level, level],
        colorB: [level, level, level],
      }),
    )
  const detector = createFaceEventDetector()
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  detector.observe({ descriptor: strongPanel([26, 27], 133), timestampMs: 100, ordinal: 1 })
  const band = detector.observe({
    descriptor: strongPanel([26, 27], 127),
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(band.reason, 'local-hysteresis')
  const accepted = detector.observe({
    descriptor: strongPanel([26, 27], 133),
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(accepted.event?.kind, 'local-change')

  const incompatible = createFaceEventDetector()
  incompatible.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  incompatible.observe({ descriptor: strongPanel([26, 27], 133), timestampMs: 100, ordinal: 1 })
  const shifted = incompatible.observe({
    descriptor: strongPanel([70, 71], 127),
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(shifted.event, null)
  const restarted = incompatible.observe({
    descriptor: strongPanel([26, 27], 133),
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(restarted.promote, false)
  assert.equal(restarted.pending, 'local')
  assert.equal(incompatible.events.length, 1)

  const directionDetector = createFaceEventDetector()
  directionDetector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  directionDetector.observe({
    descriptor: describe(
      localPanelFrame({
        tiles: [26, 27],
        colorA: [122, 122, 122],
        colorB: [144, 144, 144],
      }),
    ),
    timestampMs: 100,
    ordinal: 1,
  })
  const flipped = directionDetector.observe({
    descriptor: strongPanel([26, 27], 127),
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(flipped.event, null)
  const afterFlip = directionDetector.observe({
    descriptor: describe(
      localPanelFrame({
        tiles: [26, 27],
        colorA: [122, 122, 122],
        colorB: [144, 144, 144],
      }),
    ),
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(afterFlip.promote, false)
  assert.equal(afterFlip.pending, 'local')
})

test('evolving local events merge while a decisive return is not swallowed', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const firstPanel = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [170, 170, 170],
      colorB: [190, 190, 190],
    }),
  )
  const strongerPanel = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [210, 210, 210],
      colorB: [250, 250, 250],
    }),
  )
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  const entry = detector.observe({ descriptor: firstPanel, timestampMs: 100, ordinal: 1 })
  assert.equal(entry.event?.kind, 'local-entry')
  const evolved = detector.observe({
    descriptor: strongerPanel,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(evolved.action, 'merge')
  assert.equal(evolved.eventId, entry.eventId)
  assert.equal(detector.events.length, 2)
  const returned = detector.observe({
    descriptor: background,
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(returned.event?.kind, 'reappearance')
  assert.equal(returned.event?.aba, true)
  assert.equal(detector.events.length, 3)
})

test('textured local exit is detected when an object leaves', () => {
  const detector = createFaceEventDetector()
  const withPanel = describe(
    localPanelFrame({
      tiles: [40],
      colorA: [190, 190, 190],
      colorB: [230, 230, 230],
    }),
  )
  const background = describe(solidFrame(BACKGROUND))
  detector.observe({ descriptor: withPanel, timestampMs: 0, ordinal: 0 })
  const exit = detector.observe({ descriptor: background, timestampMs: 100, ordinal: 1 })
  assert.equal(exit.promote, true)
  assert.equal(exit.event?.kind, 'local-exit')
})

test('narrow moving local noise stays bounded while a persistent local panel and return remain real events', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const panel = (tile: number) =>
    describe(
      localPanelFrame({
        tiles: [tile],
        colorA: [190, 190, 190],
        colorB: [230, 230, 230],
      }),
    )
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  for (let index = 0; index < 12; index++) {
    const decision = detector.observe({
      descriptor: panel(20 + index),
      timestampMs: (index + 1) * 100,
      ordinal: index + 1,
    })
    assert.notEqual(decision.event?.kind, 'reappearance')
  }
  assert.ok(detector.events.length <= 2)
  assert.equal(detector.metadata.abaEventCount, 0)
  assert.equal(detector.metadata.cutEventCount, 0)

  detector.observe({ descriptor: panel(40), timestampMs: 1300, ordinal: 13 })
  const persistent = detector.observe({ descriptor: panel(40), timestampMs: 1400, ordinal: 14 })
  assert.equal(persistent.promote, true)
  assert.equal(persistent.event?.kind, 'local-entry')
  const returned = detector.observe({ descriptor: background, timestampMs: 1500, ordinal: 15 })
  assert.equal(returned.event?.kind, 'reappearance')
  assert.equal(returned.event?.aba, true)
  assert.equal(detector.metadata.abaEventCount, 1)
})

test('evolving proposals keep the occurrence while capturing the actual observation PTS', () => {
  const detector = createFaceEventDetector()
  const decisions = [40, 52, 64, 76].map((level, index) =>
    detector.observe({
      descriptor: describe(solidFrame([level, level, level])),
      timestampMs: index * 100,
      ordinal: index,
    }),
  )
  assert.equal(decisions[0]?.event?.kind, 'opening')
  assert.equal(decisions[1]?.event?.kind, 'cumulative-change')
  assert.equal(decisions[2]?.event?.kind, 'cumulative-change')
  assert.equal(decisions[3]?.event?.kind, 'cumulative-change')
  assert.equal(decisions[1]?.eventId, decisions[2]?.eventId)
  assert.equal(decisions[2]?.eventId, decisions[3]?.eventId)
  assert.deepEqual(
    decisions.slice(1).map((decision) => decision.proposal?.timestampMs),
    [100, 200, 300],
  )
  assert.deepEqual(
    decisions.slice(1).map((decision) => decision.proposal?.ordinal),
    [1, 2, 3],
  )
  assert.equal(decisions[3]?.proposal?.eventId, decisions[1]?.event?.id)
  assert.equal(decisions[3]?.proposal?.replacesEventId, decisions[1]?.event?.id)
  assert.deepEqual(
    decisions.slice(1).map((decision) => decision.event?.descriptor.meanLuma),
    [52, 64, 76],
  )
})

test('cumulative pose/camera measures against the last accepted state and merges evolution', () => {
  const detector = createFaceEventDetector()
  const levels = [128, 132, 136, 140, 144, 148, 152]
  levels.forEach((level, index) => {
    const descriptor = describe(solidFrame([level, level, level]))
    const decision = detector.observe({
      descriptor,
      timestampMs: index * 100,
      ordinal: index,
    })
    if (index === 0) assert.equal(decision.event?.kind, 'opening')
    if (index > 0 && index < 3) assert.equal(decision.event, null)
    if (index === 3) {
      assert.equal(decision.promote, true)
      assert.equal(decision.event?.kind, 'cumulative-change')
    }
  })
  const cumulativeEvents = detector.events.filter((event) => event.kind === 'cumulative-change')
  assert.equal(cumulativeEvents.length, 1)
  assert.equal(detector.events.length, 2)
  assert.equal(detector.currentState?.descriptor.meanLuma, 152)
  assert.equal(detector.events[1]?.descriptor.meanLuma, 152)
})

test('coherent textured brightness shift is a flash, not a local change or ABA', () => {
  const base = describe(
    checkerFrame({
      colorA: [60, 60, 60],
      colorB: [100, 100, 100],
      size: 4,
    }),
  )
  const brighter = describe(
    makeFrame({
      pixel: (x, y) => {
        const even = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0
        const value = (even ? 60 : 100) + 40
        return [value, value, value, 255]
      },
    }),
  )
  const difference = compareFaceDescriptors(base, brighter)
  assert.equal(difference.compensatedMeanAbsoluteDifference, 0)
  assert.equal(difference.medianLumaShift, 40)
  const detector = createFaceEventDetector()
  detector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  const flash = detector.observe({ descriptor: brighter, timestampMs: 100, ordinal: 1 })
  assert.equal(flash.promote, false)
  assert.equal(flash.pending, 'light')
  assert.equal(flash.event, null)
  const returned = detector.observe({ descriptor: base, timestampMs: 200, ordinal: 2 })
  assert.equal(returned.event, null)
  assert.equal(detector.events.length, 1)
  assert.equal(detector.metadata.abaEventCount, 0)
})

test('100ms of light stays pending, a single 300ms display proves sustained light', () => {
  const base = describe(solidFrame([128, 128, 128]))
  const brighter = describe(solidFrame([158, 158, 158]))
  const shortDetector = createFaceEventDetector()
  shortDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  const short = shortDetector.observe({
    descriptor: brighter,
    timestampMs: 100,
    ordinal: 1,
    durationMs: 100,
  })
  assert.equal(short.promote, false)
  assert.equal(short.pending, 'light')
  const cleared = shortDetector.observe({ descriptor: base, timestampMs: 200, ordinal: 2 })
  assert.equal(cleared.event, null)
  assert.equal(shortDetector.events.length, 1)

  const longDetector = createFaceEventDetector()
  longDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  const longDisplay = longDetector.observe({
    descriptor: brighter,
    timestampMs: 100,
    ordinal: 1,
    durationMs: 300,
  })
  assert.equal(longDisplay.promote, true)
  assert.equal(longDisplay.event?.kind, 'sustained-light')
  assert.equal(longDisplay.event?.cut, false)

  const twoFrameDetector = createFaceEventDetector()
  twoFrameDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  twoFrameDetector.observe({ descriptor: brighter, timestampMs: 100, ordinal: 1 })
  const stillPending = twoFrameDetector.observe({
    descriptor: brighter,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(stillPending.promote, false)
  assert.equal(twoFrameDetector.events.length, 1)

  const bandDetector = createFaceEventDetector()
  const dimmer = describe(solidFrame([146, 146, 146]))
  bandDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  bandDetector.observe({ descriptor: brighter, timestampMs: 100, ordinal: 1 })
  const band = bandDetector.observe({
    descriptor: dimmer,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(band.pending, 'light')
  const bandAccepted = bandDetector.observe({
    descriptor: dimmer,
    timestampMs: 350,
    ordinal: 3,
  })
  assert.equal(bandAccepted.event?.kind, 'sustained-light')
  assert.equal(
    releaseFaceEventThreshold(FACE_EVENT_THRESHOLDS.sustainedLightShift),
    24 * 0.65,
  )

  const cancelledDetector = createFaceEventDetector()
  const belowRelease = describe(solidFrame([138, 138, 138]))
  cancelledDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  cancelledDetector.observe({ descriptor: brighter, timestampMs: 100, ordinal: 1 })
  cancelledDetector.observe({ descriptor: belowRelease, timestampMs: 200, ordinal: 2 })
  const restarted = cancelledDetector.observe({
    descriptor: brighter,
    timestampMs: 350,
    ordinal: 3,
  })
  assert.equal(restarted.promote, false)
  assert.equal(cancelledDetector.events.length, 1)
})

test('ABA reappearance is emitted only after a confirmed distinct intervening state', () => {
  const detector = createFaceEventDetector()
  const stateA = describe(sceneFrame(0))
  const stateB = describe(sceneFrame(1))
  detector.observe({ descriptor: stateA, timestampMs: 0, ordinal: 0 })
  const enterB = detector.observe({ descriptor: stateB, timestampMs: 100, ordinal: 1 })
  assert.equal(enterB.event?.kind, 'scene-cut')
  const returnA = detector.observe({ descriptor: stateA, timestampMs: 200, ordinal: 2 })
  assert.equal(returnA.promote, true)
  assert.equal(returnA.event?.kind, 'reappearance')
  assert.equal(returnA.event?.aba, true)
  assert.equal(returnA.event?.stateId, detector.events[0]?.stateId)
  assert.equal(returnA.event?.matchedEventId, detector.events[0]?.id)
  assert.equal(returnA.event?.interveningEventId, enterB.event?.id)
  assert.equal(returnA.event?.previousStateId, enterB.event?.stateId)
  assert.equal(detector.metadata.abaEventCount, 1)

  const unconfirmed = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const subtle = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [122, 122, 122],
      colorB: [144, 144, 144],
    }),
  )
  unconfirmed.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  unconfirmed.observe({ descriptor: subtle, timestampMs: 100, ordinal: 1 })
  const noReturn = unconfirmed.observe({
    descriptor: background,
    timestampMs: 200,
    ordinal: 2,
  })
  assert.equal(noReturn.event, null)
  assert.equal(unconfirmed.events.length, 1)
})

test('repeated same-view alternation saturates ABA instead of emitting every frame', () => {
  const detector = createFaceEventDetector()
  const stateA = describe(sceneFrame(0))
  const stateB = describe(sceneFrame(1))
  let promotions = 0
  for (let index = 0; index < 512; index++) {
    const decision = detector.observe({
      descriptor: index % 2 === 0 ? stateA : stateB,
      timestampMs: index * 100,
      ordinal: index,
    })
    if (decision.promote) promotions += 1
  }
  assert.equal(promotions, 4)
  assert.equal(detector.events.length, 4)
  assert.equal(detector.metadata.abaEventCount, 2)
  assert.equal(detector.metadata.usefulEventCount, 4)
})

test('reordered same-state gap cannot use a future descriptor for ABA', () => {
  const detector = createFaceEventDetector()
  const state100 = describe(solidFrame([100, 100, 100]))
  const state107 = describe(solidFrame([107, 107, 107]))
  const state93 = describe(solidFrame([93, 93, 93]))
  const middle = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [170, 170, 170],
      colorB: [230, 230, 230],
      base: [107, 107, 107],
    }),
  )
  detector.observe({ descriptor: state100, timestampMs: 3000, ordinal: 0 })
  const gap = detector.observe({ descriptor: state107, timestampMs: 0, ordinal: 1 })
  assert.equal(gap.gap, true)
  assert.equal(gap.reason, 'gap-same-state')
  assert.equal(detector.currentState?.descriptor.meanLuma, 107)
  detector.observe({ descriptor: middle, timestampMs: 100, ordinal: 2 })
  assert.equal(areFaceDescriptorsSimilar({ left: state100, right: state93 }), true)
  assert.equal(areFaceDescriptorsSimilar({ left: state107, right: state93 }), false)
  const returning = detector.observe({
    descriptor: state93,
    timestampMs: 200,
    ordinal: 3,
  })
  assert.notEqual(returning.event?.kind, 'reappearance')
  assert.equal(returning.event?.aba ?? false, false)
  assert.equal(detector.metadata.abaEventCount, 0)
})

test('run-local actual stable descriptor survives evolving and cut history for ABA', () => {
  const detector = createSceneDetector()
  detector.observe({ descriptor: describe(solidFrame([128, 128, 128])), timestampMs: 0, ordinal: 0 })
  detector.observe({ descriptor: describe(solidFrame([140, 140, 140])), timestampMs: 100, ordinal: 1 })
  detector.observe({ descriptor: describe(solidFrame([152, 152, 152])), timestampMs: 200, ordinal: 2 })
  detector.observe({ descriptor: describe(solidFrame([152, 152, 152])), timestampMs: 300, ordinal: 3 })
  const cut = detector.observe({
    descriptor: describe(
      checkerFrame({ colorA: [0, 0, 0], colorB: [120, 120, 120], size: 4 }),
    ),
    timestampMs: 400,
    ordinal: 4,
  })
  assert.equal(cut.event?.kind, 'scene-cut')
  const returned = detector.observe({
    descriptor: describe(solidFrame([152, 152, 152])),
    timestampMs: 500,
    ordinal: 5,
  })
  assert.equal(returned.event?.kind, 'reappearance')
  assert.equal(returned.event?.aba, true)
  assert.equal(returned.event?.descriptor.meanLuma, 152)
  assert.equal(returned.event?.matchedStateId, 2)
  assert.equal(detector.metadata.abaEventCount, 1)
})

function createSceneDetector() {
  return createFaceEventDetector()
}

test('gaps reset adjacent persistence without dropping global history and mark uncertain changes', () => {
  const detector = createFaceEventDetector()
  const stateA = describe(sceneFrame(0))
  const stateB = describe(sceneFrame(1))
  detector.observe({ descriptor: stateA, timestampMs: 1000, ordinal: 0, regionId: 'g1' })
  const cut = detector.observe({
    descriptor: stateB,
    timestampMs: 1100,
    ordinal: 1,
    regionId: 'g1',
  })
  assert.equal(cut.event?.kind, 'scene-cut')
  const afterGap = detector.observe({
    descriptor: stateA,
    timestampMs: 0,
    ordinal: 2,
    regionId: 'g2',
  })
  assert.equal(afterGap.gap, true)
  assert.equal(afterGap.gapReason, 'region-change')
  assert.equal(afterGap.event?.kind, 'uncertain-change')
  assert.equal(afterGap.event?.uncertain, true)
  assert.equal(afterGap.event?.cut, false)
  assert.equal(afterGap.event?.aba, false)
  assert.equal(detector.events.length, 3)
  assert.equal(detector.events[0]?.kind, 'opening')
  assert.equal(detector.metadata.gapCount, 1)

  const localDetector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const weak = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [122, 122, 122],
      colorB: [144, 144, 144],
    }),
  )
  localDetector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  localDetector.observe({ descriptor: weak, timestampMs: 100, ordinal: 1 })
  const gapSame = localDetector.observe({
    descriptor: background,
    timestampMs: 200,
    ordinal: 2,
    gap: true,
  })
  assert.equal(gapSame.event, null)
  assert.equal(gapSame.gap, true)
  const afterReset = localDetector.observe({
    descriptor: weak,
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(afterReset.pending, 'local')
  assert.equal(afterReset.promote, false)
  assert.equal(localDetector.events.length, 1)
  assert.equal(localDetector.events[0]?.kind, 'opening')

  const lightDetector = createFaceEventDetector()
  const base = describe(solidFrame([128, 128, 128]))
  const brighter = describe(solidFrame([158, 158, 158]))
  lightDetector.observe({ descriptor: base, timestampMs: 0, ordinal: 0 })
  lightDetector.observe({ descriptor: brighter, timestampMs: 100, ordinal: 1 })
  lightDetector.observe({
    descriptor: base,
    timestampMs: 200,
    ordinal: 2,
    gap: true,
  })
  const lightRestart = lightDetector.observe({
    descriptor: brighter,
    timestampMs: 300,
    ordinal: 3,
  })
  assert.equal(lightRestart.promote, false)
  assert.equal(lightRestart.pending, 'light')
  assert.equal(lightDetector.events.length, 1)
})

test('out-of-order PTS and reordered regions do not infer ABA or persistence through gaps', () => {
  const detector = createFaceEventDetector()
  const stateA = describe(sceneFrame(0))
  const stateB = describe(sceneFrame(1))
  const stateC = describe(sceneFrame(2))
  detector.observe({ descriptor: stateA, timestampMs: 2000, ordinal: 0, regionId: 'g1' })
  detector.observe({ descriptor: stateB, timestampMs: 2100, ordinal: 1, regionId: 'g1' })
  const reorderedRegion = detector.observe({
    descriptor: stateA,
    timestampMs: 100,
    ordinal: 2,
    regionId: 'g2',
  })
  assert.equal(reorderedRegion.gap, true)
  assert.equal(reorderedRegion.event?.kind, 'uncertain-change')
  assert.equal(reorderedRegion.event?.aba, false)
  const backwards = detector.observe({
    descriptor: stateC,
    timestampMs: 50,
    ordinal: 3,
    regionId: 'g2',
  })
  assert.equal(backwards.gap, true)
  assert.equal(backwards.gapReason, 'reordered')
  assert.equal(backwards.event?.aba, false)
  assert.equal(detector.events[0]?.kind, 'opening')
  assert.equal(detector.events[1]?.kind, 'scene-cut')

  const pendingDetector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const weak = describe(
    localPanelFrame({
      tiles: [26, 27],
      colorA: [122, 122, 122],
      colorB: [144, 144, 144],
    }),
  )
  pendingDetector.observe({
    descriptor: background,
    timestampMs: 200,
    ordinal: 0,
    regionId: 'g1',
  })
  pendingDetector.observe({
    descriptor: weak,
    timestampMs: 300,
    ordinal: 1,
    regionId: 'g1',
  })
  const reordered = pendingDetector.observe({
    descriptor: weak,
    timestampMs: 250,
    ordinal: 2,
    regionId: 'g1',
  })
  assert.equal(reordered.gap, true)
  assert.equal(reordered.gapReason, 'reordered')
  assert.equal(reordered.event?.kind, 'uncertain-change')
})

test('history is capped at 64 events plus current state, summaries survive eviction', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  const panel = (tile: number) =>
    describe(
      localPanelFrame({
        tiles: [tile],
        colorA: [210, 210, 210],
        colorB: [240, 240, 240],
      }),
    )
  let ordinal = 0
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: ordinal++ })
  for (let index = 0; index < 50; index++) {
    detector.observe({
      descriptor: panel(10 + (index % 60)),
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
    detector.observe({
      descriptor: background,
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
  }
  assert.equal(detector.metadata.usefulEventCount, 101)
  assert.equal(detector.events.length, FACE_MAX_EVENTS)
  assert.equal(detector.metadata.eventCount, FACE_MAX_EVENTS)
  assert.ok(detector.metadata.droppedEventCount >= 37)
  assert.equal(detector.segments.length, FACE_MAX_SEGMENTS)
  assert.equal(
    detector.segments.reduce((sum, segment) => sum + segment.eventCount, 0),
    101,
  )
  assert.equal(detector.segments[0]?.startTimestampMs, 0)
  assert.ok((detector.segments[0]?.endTimestampMs ?? 0) > 0)
  assert.ok(detector.currentState !== null)
  assert.equal(detector.currentState.descriptor.sourceWidth, WIDTH)
  for (const event of detector.events) {
    assert.equal(event.descriptor.tileLuma.length, FACE_TILE_COUNT)
  }
})

test('boundary metadata splits accurately under history pressure and after quality upgrades', () => {
  const background = describe(solidFrame(BACKGROUND))
  const panel = (tile: number) =>
    describe(
      localPanelFrame({
        tiles: [tile],
        colorA: [210, 210, 210],
        colorB: [240, 240, 240],
      }),
    )
  const pressureDetector = createFaceEventDetector({ maxEvents: 4 })
  let pressureOrdinal = 0
  pressureDetector.observe({ descriptor: background, timestampMs: 0, ordinal: pressureOrdinal++ })
  for (let index = 0; index < 6; index++) {
    pressureDetector.observe({
      descriptor: panel(10 + index),
      timestampMs: pressureOrdinal * 100,
      ordinal: pressureOrdinal++,
    })
    pressureDetector.observe({
      descriptor: background,
      timestampMs: pressureOrdinal * 100,
      ordinal: pressureOrdinal++,
    })
  }
  assert.equal(pressureDetector.events.length, 4)
  assert.equal(pressureDetector.metadata.usefulEventCount, 13)
  assert.equal(pressureDetector.segments.length, 2)
  assert.equal(pressureDetector.segments[0]?.usefulEventCount, 11)
  assert.equal(pressureDetector.segments[1]?.usefulEventCount, 2)
  assert.equal(pressureDetector.segments[0]?.startTimestampMs, 0)
  assert.equal(pressureDetector.segments[0]?.endTimestampMs, 1000)
  assert.equal(pressureDetector.segments[1]?.startTimestampMs, 1100)
  assert.equal(
    pressureDetector.segments.reduce((sum, segment) => sum + segment.eventCount, 0),
    13,
  )

  for (let index = 0; index < 5; index++) {
    pressureDetector.observe({
      descriptor: panel(20 + index),
      timestampMs: pressureOrdinal * 100,
      ordinal: pressureOrdinal++,
    })
    pressureDetector.observe({
      descriptor: background,
      timestampMs: pressureOrdinal * 100,
      ordinal: pressureOrdinal++,
    })
  }
  pressureDetector.observe({
    descriptor: panel(30),
    timestampMs: pressureOrdinal * 100,
    ordinal: pressureOrdinal++,
  })
  assert.equal(pressureDetector.metadata.usefulEventCount, 24)
  assert.equal(pressureDetector.segments.length, 3)
  assert.equal(
    pressureDetector.segments.reduce((sum, segment) => sum + segment.usefulEventCount, 0),
    24,
  )
  assert.equal(
    pressureDetector.segments.reduce((sum, segment) => sum + segment.eventCount, 0),
    24,
  )
  assert.equal(pressureDetector.events.length, 4)

  const qualityDetector = createFaceEventDetector({ maxEvents: 4 })
  let qualityOrdinal = 0
  qualityDetector.observe({ descriptor: background, timestampMs: 0, ordinal: qualityOrdinal++ })
  for (let index = 1; index <= 8; index++) {
    qualityDetector.observe({
      descriptor: withQuality(background, background.quality + index * 0.05),
      timestampMs: qualityOrdinal * 100,
      ordinal: qualityOrdinal++,
    })
  }
  for (let index = 0; index < 6; index++) {
    qualityDetector.observe({
      descriptor: panel(40 + index),
      timestampMs: qualityOrdinal * 100,
      ordinal: qualityOrdinal++,
    })
    qualityDetector.observe({
      descriptor: background,
      timestampMs: qualityOrdinal * 100,
      ordinal: qualityOrdinal++,
    })
  }
  assert.equal(qualityDetector.events.length, 4)
  assert.equal(qualityDetector.metadata.usefulEventCount, 13)
  assert.equal(qualityDetector.segments.length, 2)
  assert.equal(qualityDetector.segments[0]?.usefulEventCount, 11)
  assert.equal(qualityDetector.segments[1]?.usefulEventCount, 2)
  assert.equal(qualityDetector.segments[0]?.eventCount, 19)
  assert.equal(qualityDetector.segments[1]?.eventCount, 2)
  assert.equal(
    qualityDetector.segments.reduce((sum, segment) => sum + segment.eventCount, 0),
    21,
  )
})

test('segmentation stays one for 12 useful events and splits after useful representative 8-12 on 13th', () => {
  const background = describe(solidFrame(BACKGROUND))
  const panel = (tile: number) =>
    describe(
      localPanelFrame({
        tiles: [tile],
        colorA: [210, 210, 210],
        colorB: [240, 240, 240],
      }),
    )
  const shortDetector = createFaceEventDetector()
  shortDetector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  let shortOrdinal = 1
  for (let index = 0; index < 5; index++) {
    shortDetector.observe({
      descriptor: panel(10 + index),
      timestampMs: shortOrdinal * 100,
      ordinal: shortOrdinal++,
    })
    shortDetector.observe({
      descriptor: background,
      timestampMs: shortOrdinal * 100,
      ordinal: shortOrdinal++,
    })
  }
  shortDetector.observe({
    descriptor: panel(20),
    timestampMs: shortOrdinal * 100,
    ordinal: shortOrdinal++,
  })
  assert.equal(shortDetector.metadata.usefulEventCount, 12)
  assert.equal(shortDetector.segments.length, 1)

  const detector = createFaceEventDetector()
  let ordinal = 0
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: ordinal++ })
  for (let index = 0; index < 6; index++) {
    detector.observe({
      descriptor: panel(10 + index),
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
    detector.observe({
      descriptor: background,
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
  }
  assert.equal(detector.metadata.usefulEventCount, 13)
  assert.equal(detector.segments.length, 2)
  assert.equal(detector.segments[0]?.usefulEventCount, 11)
  assert.equal(detector.segments[1]?.usefulEventCount, 2)
  const events = detector.events
  assert.equal(events[0]?.segmentId, 0)
  assert.equal(events.at(-1)?.segmentId, 1)
  assert.equal(detector.segmentForEvent(events[0]?.id ?? 0), 0)
  assert.equal(detector.segmentForEvent(events.at(-1)?.id ?? 0), 1)
})

test('quality upgrades do not consume segment boundary positions', () => {
  const detector = createFaceEventDetector()
  const background = describe(solidFrame(BACKGROUND))
  detector.observe({ descriptor: background, timestampMs: 0, ordinal: 0 })
  for (let index = 1; index <= 8; index++) {
    detector.observe({
      descriptor: withQuality(background, Math.min(1, background.quality + index * 0.05)),
      timestampMs: index * 100,
      ordinal: index,
    })
  }
  const panel = (tile: number) =>
    describe(
      localPanelFrame({
        tiles: [tile],
        colorA: [210, 210, 210],
        colorB: [240, 240, 240],
      }),
    )
  let ordinal = 9
  for (let index = 0; index < 6; index++) {
    detector.observe({
      descriptor: panel(10 + index),
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
    detector.observe({
      descriptor: background,
      timestampMs: ordinal * 100,
      ordinal: ordinal++,
    })
  }
  assert.equal(detector.metadata.usefulEventCount, 13)
  assert.equal(detector.segments.length, 2)
  assert.equal(
    detector.segments[0]?.usefulEventCount + (detector.segments[1]?.usefulEventCount ?? 0),
    13,
  )
  assert.equal(detector.segments[0]?.usefulEventCount, 11)
  assert.equal(detector.segments[1]?.usefulEventCount, 2)
})

test('long static clips and single-segment hints never split', () => {
  const detector = createFaceEventDetector()
  const descriptor = describe(solidFrame(BACKGROUND))
  for (let index = 0; index < 50; index++) {
    detector.observe({
      descriptor,
      timestampMs: index * 10_000,
      ordinal: index,
    })
  }
  assert.equal(detector.events.length, 1)
  assert.equal(detector.segments.length, 1)
  assert.equal(detector.metadata.usefulEventCount, 1)

  const hinted = createFaceEventDetector({ singleSegment: true })
  const stateA = describe(sceneFrame(0))
  const stateB = describe(sceneFrame(1))
  for (let index = 0; index < 20; index++) {
    hinted.observe({
      descriptor: index % 2 === 0 ? stateA : stateB,
      timestampMs: index * 100,
      ordinal: index,
    })
  }
  assert.equal(hinted.metadata.singleSegment, true)
  assert.equal(hinted.segments.length, 1)
})

test('segment split prioritizes cut, then local/ABA, then cumulative near events 8-12', () => {
  const detector = createFaceEventDetector()
  let ordinal = 0
  function push(source: FaceDescriptorSource) {
    const decision = detector.observe({
      descriptor: describe(source),
      timestampMs: ordinal * 100,
      ordinal,
    })
    ordinal += 1
    return decision.event ?? undefined
  }
  const eventList: ReturnType<typeof push>[] = []
  function pushEvent(source: FaceDescriptorSource): void {
    const event = push(source)
    if (event) eventList.push(event)
  }
  pushEvent(solidFrame(BACKGROUND))
  for (let index = 0; index < 3; index++) {
    pushEvent(
      localPanelFrame({
        tiles: [10 + index],
        colorA: [210, 210, 210],
        colorB: [240, 240, 240],
      }),
    )
    pushEvent(solidFrame(BACKGROUND))
  }
  assert.equal(eventList.length, 7)
  push(solidFrame([116, 116, 116]))
  push(solidFrame([120, 120, 120]))
  pushEvent(solidFrame([124, 124, 124]))
  pushEvent(
    localPanelFrame({
      tiles: [40],
      colorA: [200, 200, 200],
      colorB: [240, 240, 240],
      base: [124, 124, 124],
    }),
  )
  const darkA: Rgb = [10, 20, 60]
  const darkB: Rgb = [150, 170, 220]
  pushEvent(checkerFrame({ colorA: darkA, colorB: darkB, size: 4 }))
  const shiftedChecker = (delta: number) =>
    checkerFrame({
      colorA: [darkA[0] + delta, darkA[1] + delta, darkA[2] + delta],
      colorB: [darkB[0] + delta, darkB[1] + delta, darkB[2] + delta],
      size: 4,
    })
  push(shiftedChecker(4))
  push(shiftedChecker(8))
  pushEvent(shiftedChecker(12))
  pushEvent(
    makeFrame({
      pixel: (x, y) => {
        if (tileIndexOf(x, y) === 10) {
          const even = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 === 0
          const value = even ? 230 : 190
          return [value, value, value, 255]
        }
        const even = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0
        const color = even ? darkA : darkB
        return [color[0] + 12, color[1] + 12, color[2] + 12, 255]
      },
    }),
  )
  pushEvent(shiftedChecker(12))
  assert.equal(eventList.length, 13)
  assert.equal(eventList[7]?.kind, 'cumulative-change')
  assert.ok((eventList[8]?.kind ?? '').startsWith('local-'))
  assert.equal(eventList[9]?.kind, 'scene-cut')
  assert.equal(eventList[10]?.kind, 'cumulative-change')
  assert.ok((eventList[11]?.kind ?? '').startsWith('local-'))
  assert.equal(eventList[12]?.kind, 'reappearance')
  assert.equal(detector.segments.length, 2)
  assert.equal(detector.segments[0]?.usefulEventCount, 10)
  assert.equal(detector.segments[1]?.usefulEventCount, 3)
  const cutEvent = detector.events.find((event) => event.id === eventList[9]?.id)
  const afterCut = detector.events.find((event) => event.id === eventList[10]?.id)
  assert.equal(cutEvent?.segmentId, 0)
  assert.equal(afterCut?.segmentId, 1)
})
