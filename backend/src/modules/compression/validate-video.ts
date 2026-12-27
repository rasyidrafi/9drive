import { cappedRate, encodeAac, fpsFilter } from './video-policy.js'
import { inspectContainer } from './validate-video-container.js'
import { compareProbes } from './validate-video-compare.js'
import { probeVideo, sideData, type Probe } from './validate-video-probe.js'
import { validateSeiNals } from './validate-video-nals.js'
import { RESTRICTED_MOV_INPUT_ARGS, runProcess, type ProcessResult } from './validate-video-process.js'
import { unsafe } from './validate-io.js'
import type { Asset } from './validate.js'

const MAX_SSIM_OUTPUT_BYTES = 67_108_864
const MIN_SSIM_FRAME_SCORE = 0.90
const MAX_SSIM_FRAME_SCORE = 1.000001
const MIN_SSIM_AVERAGE_SCORE = 0.96
const SSIM_REPORT_PATTERN = /^n:(\d+) .*\bAll:([0-9.]+)(?:\s|$)/
const SSIM_FILTER = 'setpts=PTS-STARTPTS[v0];[1:v:0]setpts=PTS-STARTPTS[v1];[v0][v1]ssim=stats_file=-:shortest=1:repeatlast=0[v]'

async function runSsim(options: { source: Asset; output: Asset; signal: AbortSignal; capped: boolean }): Promise<ProcessResult> {
  return await runProcess({
    program: 'ffmpeg',
    args: [
      '-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-xerror', '-max_alloc', '67108864',
      '-filter_threads', '1', '-filter_complex_threads', '1',
      ...RESTRICTED_MOV_INPUT_ARGS, '-i', 'pipe:0',
      ...RESTRICTED_MOV_INPUT_ARGS, '-i', 'pipe:3',
      '-filter_complex', `[0:v:0]${options.capped ? `${fpsFilter},` : ''}${SSIM_FILTER}`, '-map', '[v]', '-f', 'null', '-',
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
    if (!Number.isFinite(score) || score < MIN_SSIM_FRAME_SCORE || score > MAX_SSIM_FRAME_SCORE) unsafe()
    total += score
  }
  if (total / lines.length < MIN_SSIM_AVERAGE_SCORE) unsafe()
}

// WHY: Compare every decoded video frame, not just headers or a thumbnail; the second full-stream hashes fence mutations between probing and comparison.
function validateSsimResult(options: { result: ProcessResult; sourceProbe: Probe; outputProbe: Probe }): void {
  if (options.result.stderr.trim() !== '' || options.result.hashes[0] !== options.sourceProbe.hash ||
      options.result.hashes[1] !== options.outputProbe.hash) unsafe()
  const lines = options.result.stdout.trim().split('\n')
  validateSsimScores(lines, options.outputProbe.timeline.times.length)
}

type ValidateVideoOptions = {
  source: Asset
  output: Asset
  expectedHash: string
  signal: AbortSignal
}

// WHY: Re-encode independently; matching duration and channels cannot rule out substituted audio.
async function audioDigest({ asset, signal, probe }: { asset: Asset; signal: AbortSignal; probe: Probe }) {
  const codec = probe.audio?.codec_name === 'aac' ? ['-c:a', 'copy'] : encodeAac
  const result = await runProcess({
    program: 'ffmpeg',
    args: ['-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864', ...RESTRICTED_MOV_INPUT_ARGS,
      '-i', 'pipe:0', '-map', '0:a:0', ...codec, '-f', 'hash', '-hash', 'sha256', 'pipe:1'],
    assets: [asset], signal, outputLimit: 1024,
  })
  if (result.stderr.trim() || result.hashes[0] !== probe.hash || !/^SHA256=[a-f0-9]{64}$/.test(result.stdout.trim())) unsafe()
  return result.stdout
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
    const expected = await audioDigest({ asset: inspectedSource, signal, probe: sourceProbe })
    if (expected !== await audioDigest({ asset: output, signal, probe: outputProbe })) unsafe()
  }
  const sourceSei = await sourceSeiHashes({ asset: inspectedSource, signal, probe: sourceProbe })
  const outputSei = await validateSeiNals({ asset: output, expectedHash: outputProbe.hash, signal })
  validateSeiMatches({ source: sourceProbe, output: outputProbe, sourceHashes: sourceSei, outputHashes: outputSei })
  const ssimResult = await runSsim({ source: inspectedSource, output, signal, capped: cappedRate(sourceProbe.video) })
  validateSsimResult({ result: ssimResult, sourceProbe, outputProbe })
}
