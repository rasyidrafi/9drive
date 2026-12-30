import { verifyConvertedAudio } from './validate-audio.js'
import { cappedRate, fpsFilter } from './video-policy.js'
import { inspectContainer } from './validate-video-container.js'
import { compareProbes } from './validate-video-compare.js'
import { probeVideo, sideData, type Probe } from './validate-video-probe.js'
import { validateSeiNals } from './validate-video-nals.js'
import { RESTRICTED_MOV_INPUT_ARGS, webmInput, runProcess, type ProcessResult } from './validate-video-process.js'
import { unsafe } from './validate-io.js'
import type { Asset } from './validate.js'

export class VideoQualityError extends Error {}

const MAX_SSIM_OUTPUT_BYTES = 67_108_864
const MIN_SSIM_FRAME_SCORE = 0.90
const MAX_SSIM_FRAME_SCORE = 1.000001
const MIN_SSIM_AVERAGE_SCORE = 0.96
const SSIM_REPORT_PATTERN = /^n:(\d+) .*\bAll:([0-9.]+)(?:\s|$)/
const SSIM_FILTER = 'setpts=PTS-STARTPTS[v0];[1:v:0]setpts=PTS-STARTPTS[v1];[v0][v1]ssim=stats_file=-:shortest=1:repeatlast=0[v]'

async function runSsim(options: SimilarityOptions): Promise<ProcessResult> {
  // WHY: Muxers round timestamps to different time bases. Use the same millisecond clock
  // WHY: on both streams, including repaired MP4s with a high-resolution source clock.
  const comparison = SSIM_FILTER.replaceAll('setpts=PTS-STARTPTS', 'setpts=PTS-STARTPTS,settb=1/1000')
  return await runProcess({
    program: 'ffmpeg',
    args: [
      '-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-xerror', '-max_alloc', '67108864',
      '-filter_threads', '1', '-filter_complex_threads', '1',
      ...options.sourceArgs,
      ...(options.output.mimeType === 'video/webm' ? webmInput : RESTRICTED_MOV_INPUT_ARGS), '-i', 'pipe:3',
      '-filter_complex', `${options.filters}${comparison}`, '-map', '[v]', '-enc_time_base', '1:1000', '-fps_mode', 'passthrough', '-threads', '1', '-f', 'null', '-',
    ],
    assets: [options.source, options.output],
    signal: options.signal,
    outputLimit: MAX_SSIM_OUTPUT_BYTES,
  })
}

function validateSeiMatches(options: {
  source: Probe
  output: Probe
  sourceHashes: string[]
  outputHashes: string[]
}): void {
  const retained = options.source.video.codec_name === 'hevc' ? [] : options.sourceHashes
  if (options.sourceHashes.length > 1 || options.outputHashes.length > retained.length + 1 ||
      retained.some(hash => !options.outputHashes.includes(hash)) ||
      sideData(options.source.timeline.first).length !== options.sourceHashes.length ||
      sideData(options.output.timeline.first).length !== options.outputHashes.length) unsafe()
}

function validateSsimScores(lines: string[], expectedFrames: number): void {
  if (lines.length !== expectedFrames) unsafe()
  let total = 0
  for (const [index, line] of lines.entries()) {
    const match = SSIM_REPORT_PATTERN.exec(line)
    if (match === null) unsafe()
    const [, frameNumber, scoreText] = match
    if (Number(frameNumber) !== index + 1) unsafe()
    const score = Number(scoreText)
    if (!Number.isFinite(score) || score > MAX_SSIM_FRAME_SCORE) unsafe()
    if (score < MIN_SSIM_FRAME_SCORE) throw new VideoQualityError('Frame similarity below threshold')
    total += score
  }
  if (total / lines.length < MIN_SSIM_AVERAGE_SCORE) throw new VideoQualityError('Average similarity below threshold')
}

type SimilarityOptions = {
  source: Asset; output: Asset; signal: AbortSignal; sourceArgs: string[]; filters: string
  sourceHash: string; outputHash: string; frames: number
}

// WHY: Compare every decoded frame and fence mutations between probing and comparison.
export async function verifySimilarity(options: SimilarityOptions) {
  const result = await runSsim(options)
  if (result.stderr.trim() || result.hashes[0] !== options.sourceHash || result.hashes[1] !== options.outputHash) unsafe()
  validateSsimScores(result.stdout.trim().split('\n'), options.frames)
}

type ValidateVideoOptions = {
  source: Asset
  output: Asset
  expectedHash: string
  signal: AbortSignal
}

async function sourceSeiHashes({ asset, signal, probe }: { asset: Asset; signal: AbortSignal; probe: Probe }) {
  const codec = probe.video.codec_name
  if (codec !== 'h264' && codec !== 'hevc') return []
  return await validateSeiNals({ asset, expectedHash: probe.hash, signal, hevc: codec === 'hevc' })
}

export async function validateVideo(options: ValidateVideoOptions): Promise<void> {
  const { source, output, expectedHash, signal } = options
  const { facts: sourceStructure, view } = await inspectContainer({ asset: source, signal, original: true })
  const inspectedSource = view
  const { facts: outputStructure } = await inspectContainer({ asset: output, signal })
  const sourceProbe = await probeVideo({ asset: inspectedSource, structure: sourceStructure, signal })
  const outputProbe = await probeVideo({ asset: output, structure: outputStructure, signal })
  if (outputProbe.hash !== expectedHash) unsafe()
  compareProbes(sourceProbe, outputProbe)
  if (sourceProbe.audio && sourceProbe.audio.codec_name !== 'aac') {
    await verifyConvertedAudio({ asset: inspectedSource, hash: sourceProbe.hash, track: Number(sourceProbe.audio.index),
      args: [...RESTRICTED_MOV_INPUT_ARGS, '-i', 'pipe:0'] }, { asset: output, hash: expectedHash, signal })
  }
  const sourceSei = await sourceSeiHashes({ asset: inspectedSource, signal, probe: sourceProbe })
  const outputSei = await validateSeiNals({ asset: output, expectedHash: outputProbe.hash, signal })
  validateSeiMatches({ source: sourceProbe, output: outputProbe, sourceHashes: sourceSei, outputHashes: outputSei })
  await verifySimilarity({ source: inspectedSource, output, signal, sourceArgs: [...RESTRICTED_MOV_INPUT_ARGS, '-i', 'pipe:0'],
    filters: `[0:v:0]${cappedRate(sourceProbe.video) ? `${fpsFilter},` : ''}`, sourceHash: sourceProbe.hash,
    outputHash: outputProbe.hash, frames: outputProbe.timeline.times.length })
}
