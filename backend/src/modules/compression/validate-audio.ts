import type { Asset } from './validate.js'
import { unsafe } from './validate-io.js'
import { RESTRICTED_MOV_INPUT_ARGS, webmInput, runProcess } from './validate-video-process.js'

const audioReportLimit = 8_388_608
const audioWindow = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS'
const compare = 'join=inputs=2:channel_layout=quad:map=0.FL-FL|0.FR-FR|1.FL-BL|1.FR-BR,' +
  'pan=quad|c0=c0|c1=c1|c2=c0-c2|c3=c1-c3,asetnsamples=n=48000,' +
  'astats=metadata=1:reset=1:measure_perchannel=RMS_level:measure_overall=none,ametadata=print:file=-'
const silenceDb = -65
const requiredSignalRatioDb = 10
const channels = 4
const stereo = 2

type AudioInput = { asset: Asset; hash: string; args: string[]; track: number }
type AudioOutput = { asset: Asset; hash: string; signal: AbortSignal }

export class AudioQualityError extends Error {}

function checkWindow(window: string) {
  const levels = [...window.matchAll(/lavfi\.astats\.\d\.RMS_level=(-inf|-?[0-9.]+)/g)]
    .map(match => match[1] === '-inf' ? -Infinity : Number(match[1]))
  if (levels.length !== channels || levels.some(Number.isNaN)) unsafe()
  for (let channel = 0; channel < stereo; channel++) {
    const original = levels.at(channel) ?? unsafe()
    const difference = levels.at(channel + stereo) ?? unsafe()
    if (difference > Math.max(silenceDb, original - requiredSignalRatioDb)) throw new AudioQualityError('Audio similarity below threshold')
  }
}

// WHY: Compare decoded left/right samples in one-second windows; verification must never encode again.
export async function verifyConvertedAudio(source: AudioInput, output: AudioOutput) {
  const result = await runProcess({
    program: 'ffmpeg', assets: [source.asset, output.asset], signal: output.signal, outputLimit: audioReportLimit,
    args: ['-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864', '-filter_complex_threads', '1',
      ...source.args, ...(output.asset.mimeType === 'video/webm' ? webmInput : RESTRICTED_MOV_INPUT_ARGS), '-i', 'pipe:3', '-filter_complex',
      `[0:${source.track}]${audioWindow}[a];[1:a:0]${audioWindow}[b];[a][b]${compare}[comparison]`,
      '-map', '[comparison]', '-f', 'null', '-'],
  })
  if (result.hashes[0] !== source.hash || result.hashes[1] !== output.hash || result.stderr.trim()) unsafe()
  const windows = result.stdout.split('frame:').slice(1)
  if (!windows.length) unsafe()
  for (const window of windows) checkWindow(window)
}
