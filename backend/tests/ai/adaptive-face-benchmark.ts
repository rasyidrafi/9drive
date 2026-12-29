import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import process from 'node:process'
import sharp from 'sharp'
import { sampleAnimation, sampleVideo, type Frame } from '../../src/modules/media-frames/sample.js'
import { selectAdaptiveFaceCandidates, selectFaceVideoCandidates, type FaceFrameCandidate } from '../../src/modules/ai/frame-face-selection.js'
import { selectFrames } from '../../src/modules/ai/frame-selection.js'
import { loadProfileCatalog, profileId } from '../../src/modules/ai/profile-catalog.js'
import { match } from '../../src/modules/ai/people/match.js'
import { peoplePolicy, withPeoplePolicy } from '../../src/modules/ai/people/policy.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const PREVIEW_EDGE = 384
const INFERENCE_EDGE = 1536
const FACE_CANDIDATE_LIMIT = 8

type Variant = 'v1' | 'v1-limit8' | 'v2'
type Request = { assetPath: string; format: 'gif' | 'webp' | 'mp4'; variant: Variant }
type EncodedFrame = { timestampMs: number; encodedBase64: string }
type PeopleTrack = { caseId: string; trackId: string; vector: number[]; quality: Record<string, number> }
type PeopleRequest = { type: 'people'; variant: Variant; tracks: PeopleTrack[] }

function raw(frame: Frame) {
  return sharp(frame.rgba, { raw: { width: frame.width, height: frame.height, channels: 4 } })
}

async function prepareCandidates(frames: Frame[]): Promise<FaceFrameCandidate[]> {
  const candidates: FaceFrameCandidate[] = []
  for (const [index, original] of frames.entries()) {
    let preview = original
    if (Math.max(original.width, original.height) > PREVIEW_EDGE) {
      const { data, info } = await raw(original)
        .resize(PREVIEW_EDGE, PREVIEW_EDGE, { fit: 'inside' })
        .raw()
        .timeout({ seconds: 5 })
        .toBuffer({ resolveWithObject: true })
      preview = { rgba: data, width: info.width, height: info.height,
        time: original.time, timestampMs: original.timestampMs }
    }
    candidates.push({ original, preview, index })
  }
  return candidates
}

function chronological(rows: FaceFrameCandidate[]): FaceFrameCandidate[] {
  return [...rows].sort((left, right) =>
    left.original.timestampMs - right.original.timestampMs || left.index - right.index)
}

async function encodeV1Limit8(rows: FaceFrameCandidate[]): Promise<EncodedFrame[]> {
  const encoded: Array<EncodedFrame & { index: number; bytes: Buffer }> = []
  for (const { original, index } of [...rows].sort((left, right) => left.index - right.index)) {
    const bytes = await raw(original).webp({ quality: 75 }).timeout({ seconds: 5 }).toBuffer()
    if (!encoded.some((entry) => entry.bytes.equals(bytes)))
      encoded.push({ bytes, encodedBase64: bytes.toString('base64'), timestampMs: original.timestampMs, index })
  }
  return encoded
    .sort((left, right) => left.timestampMs - right.timestampMs || left.index - right.index)
    .map(({ timestampMs, encodedBase64 }) => ({ timestampMs, encodedBase64 }))
}

async function runSelection(request: Request) {
  const adaptiveFace = request.variant === 'v2'
  const isVideo = request.format === 'mp4'
  const signal = new AbortController().signal
  const assetRoot = process.env.NINE_DRIVE_ADAPTIVE_FACE_ASSETS
  if (!assetRoot) throw new Error('Missing local asset root')
  const root = resolve(assetRoot)
  const assetPath = resolve(root, request.assetPath)
  const relativeAsset = relative(root, assetPath)
  if (!relativeAsset || relativeAsset === '..' || relativeAsset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
      isAbsolute(relativeAsset)) throw new Error('Invalid local asset path')
  const source = await readFile(assetPath)
  let reachableDisplays: number | undefined
  let rangeCount = 0
  let rangeBytes = 0
  const sampleStarted = performance.now()
  const frames = isVideo
    ? await sampleVideo({
        total: source.length,
        read: async ({ start, end }) => {
          const bytes = source.subarray(start, end + 1)
          rangeCount++
          rangeBytes += bytes.length
          return bytes
        },
        signal,
        edge: INFERENCE_EDGE,
        adaptiveFace: true,
      })
    : await sampleAnimation({
        input: source,
        mime: request.format === 'gif' ? 'image/gif' : 'image/webp',
        signal,
        options: {
          edge: INFERENCE_EDGE,
          requireComplete: true,
          adaptiveFace,
          ...(adaptiveFace ? { onReachableDisplays: (count: number) => { reachableDisplays = count } } : {}),
        },
      })
  const sampleMs = performance.now() - sampleStarted
  if (frames.length === 0) throw new Error('No production samples')
  if (adaptiveFace && !isVideo && reachableDisplays === undefined)
    throw new Error('Production animation did not report reachable displays')

  const selectionStarted = performance.now()
  let candidateTimestampsMs: number[]
  let delivered: EncodedFrame[]
  if (request.variant === 'v1' && !isVideo) {
    delivered = (await selectFrames(frames, { task: 'image.classification', video: false, signal }))
      .map(({ encoded, timestampMs }) => ({ timestampMs, encodedBase64: encoded.toString('base64') }))
    candidateTimestampsMs = delivered.map(({ timestampMs }) => timestampMs)
  } else if (request.variant !== 'v2') {
    const candidates = await prepareCandidates(frames)
    const selected = selectFaceVideoCandidates(candidates, request.variant === 'v1' ? 4 : FACE_CANDIDATE_LIMIT)
    candidateTimestampsMs = chronological(selected).map(({ original }) => original.timestampMs)
    delivered = await encodeV1Limit8(selected)
  } else {
    const candidates = await prepareCandidates(frames)
    const selected = selectAdaptiveFaceCandidates(candidates, { video: isVideo, reachableDisplays })
    candidateTimestampsMs = chronological(selected).map(({ original }) => original.timestampMs)
    delivered = (await selectFrames(frames, {
      task: 'face.analysis', video: isVideo, signal, adaptiveFace: true, reachableDisplays,
    })).map(({ encoded, timestampMs }) => ({ timestampMs, encodedBase64: encoded.toString('base64') }))
  }
  const selectionMs = performance.now() - selectionStarted
  return {
    candidateTimestampsMs,
    delivered,
    sampledTimestampsMs: frames.map(({ timestampMs }) => timestampMs),
    reachableDisplays: reachableDisplays ?? null,
    rangeCount,
    rangeBytes,
    truncationReason: isVideo ? 'not-reported-by-native-protocol' : null,
    sampleMs,
    selectionMs,
  }
}

function validPeopleRequest(value: unknown): value is PeopleRequest {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  if (row.type !== 'people' || !['v1', 'v1-limit8', 'v2'].includes(String(row.variant)) ||
      !Array.isArray(row.tracks)) return false
  return row.tracks.every((item) => {
    if (item === null || typeof item !== 'object') return false
    const track = item as Record<string, unknown>
    return typeof track.caseId === 'string' && typeof track.trackId === 'string' &&
      Array.isArray(track.vector) && track.vector.length === 512 &&
      track.vector.every((value) => typeof value === 'number' && Number.isFinite(value)) &&
      track.quality !== null && typeof track.quality === 'object' &&
      Object.keys(track.quality as Record<string, unknown>).sort().join(',') ===
        'exposure,pose,sharpness,size,visibility' &&
      Object.values(track.quality as Record<string, unknown>).every((value) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)
  })
}

async function runPeopleMatching(request: PeopleRequest) {
  await loadProfileCatalog()
  const revision = 'yunet23mar-edgeface-s-gamma-v2'
  const space = profileId({ task: 'face.analysis', modelId: 'nine-drive/yunet-edgeface-s-gamma', modelRevision: revision })
  const idByKey = new Map<string, string>()
  const vectorById = new Map<string, number[]>()
  const slotByFile = new Map<string, number>()
  const faces: Face[] = request.tracks.map((track) => {
    const id = `${track.caseId}:${track.trackId}`
    const slot = slotByFile.get(track.caseId) ?? 0
    slotByFile.set(track.caseId, slot + 1)
    idByKey.set(id, id)
    vectorById.set(id, track.vector)
    return {
      id,
      fileId: track.caseId,
      resultId: track.caseId,
      slot,
      space,
      quality: withPeoplePolicy(space, () => peoplePolicy().recognitionQuality(track.quality)),
      personId: null,
      confirmed: false,
      ignored: false,
      rejected: [],
      suggestion: null,
      skipped: false,
    }
  })
  const candidates = new Set(faces.map(({ id }) => id))
  const initial: Book = { people: {}, faces: Object.fromEntries(faces.map((face) => [face.id, face])) }
  let book = initial
  const started = performance.now()
  for (const face of faces) {
    book = match(book, { target: face.id, candidates, vectors: vectorById, complete: true })
  }
  const elapsedMs = performance.now() - started
  const memberships = [...idByKey].map(([key, id]) => ({
    key,
    personId: book.faces[id]?.personId ?? null,
  }))
  return { memberships, elapsedMs }
}

export function isAdaptiveFaceSelectionRequest(value: unknown): value is Request {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.assetPath === 'string' && row.assetPath.length > 0 && !isAbsolute(row.assetPath) &&
    !row.assetPath.split(/[\\/]/).includes('..') &&
    (row.format === 'gif' || row.format === 'webp' || row.format === 'mp4') &&
    (row.variant === 'v1' || row.variant === 'v1-limit8' || row.variant === 'v2')
}

async function serveStdio() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    try {
      const request: unknown = JSON.parse(line)
      if (validPeopleRequest(request)) {
        process.stdout.write(`${JSON.stringify(await runPeopleMatching(request))}\n`)
        continue
      }
      if (!isAdaptiveFaceSelectionRequest(request)) throw new Error('Invalid benchmark request')
      const result = await runSelection(request)
      process.stdout.write(`${JSON.stringify({
        ...result,
      })}\n`)
    } catch {
      process.stdout.write('{"error":"production selection failed"}\n')
    }
  }
}

if (import.meta.main && process.argv[2] === '--stdio') await serveStdio()
