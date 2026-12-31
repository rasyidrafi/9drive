import { verifyConvertedAudio } from './validate-audio.js'
import { inspectContainer } from './validate-video-container.js'
import { compareProbes } from './validate-video-compare.js'
import { probeVideo, sideData, type Probe } from './validate-video-probe.js'
import { validateSeiNals } from './validate-video-nals.js'
import { RESTRICTED_MOV_INPUT_ARGS } from './validate-video-process.js'
import { unsafe } from './validate-io.js'
import type { Asset } from './validate.js'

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
}
