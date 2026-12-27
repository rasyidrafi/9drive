import { verifySimilarity } from './validate-video.js'
import { verifyConvertedAudio } from './validate-audio.js'
import type { Asset } from './validate.js'
import { decodeView } from './validate-video-container.js'
import { runProcess, webmInput } from './validate-video-process.js'
import { maxDurationSeconds, outputFps } from './video-policy.js'
import { unsafe } from './validate-io.js'
import { input, maxReport, movie, readMovie, streams, videoFilters, type Movie, type Track } from './movie-source.js'

const durationTolerance = 0.15

function checkTiming(original: Movie, candidate: Movie) {
  const { duration, rate } = candidate
  if (!(duration > 0) || rate > outputFps || duration > maxDurationSeconds + durationTolerance) unsafe()
  if (original.duration > 0 && Math.abs(original.duration - duration) > durationTolerance) unsafe()
  checkFrames(original, candidate)
}

function checkFrames(original: Movie, candidate: Movie) {
  const { rate } = candidate
  const frames = Number(candidate.video.nb_read_frames)
  if (!Number.isSafeInteger(frames) || frames <= 0) unsafe()
  if (original.rate <= outputFps && frames !== Number(original.video.nb_read_packets)) unsafe()
  if (original.rate > outputFps && rate !== outputFps) unsafe()
}

async function checkMovieOutput({ output, signal, expectedHash }: MovieValidation) {
  const report = await runProcess({ program: 'ffprobe', assets: [output], signal, outputLimit: maxReport,
    args: ['-v', 'error', '-max_alloc', '67108864', ...webmInput, '-i', 'pipe:0', '-count_frames',
      '-show_entries', streams, '-of', 'json'] })
  if (report.stderr.trim() || report.hashes[0] !== expectedHash) unsafe()
  const candidate = readMovie(report.stdout, expectedHash)
  const tracks = (JSON.parse(report.stdout) as { streams: Track[] }).streams
  if (tracks.length !== (candidate.audio ? 2 : 1) || candidate.video.codec_name !== 'av1') unsafe()
  if (candidate.audio && candidate.audio.codec_name !== 'opus') unsafe()
  return candidate
}

type MovieValidation = { source: Asset; output: Asset; signal: AbortSignal; expectedHash: string }
export async function verifyMovie(options: MovieValidation) {
  const { source, output, signal, expectedHash } = options
  const candidate = await checkMovieOutput(options)
  const view = await decodeView(source, signal)
  const original = await movie(view, signal)
  checkTiming(original, candidate)
  if (Boolean(original.audio) !== Boolean(candidate.audio)) unsafe()
  if (original.audio) {
    await verifyConvertedAudio({ asset: view, hash: original.hash, args: input, track: original.audio.index },
      { asset: output, hash: expectedHash, signal })
  }
  await verifySimilarity({ source: view, output, signal, sourceArgs: input, sourceHash: original.hash,
    filters: `[0:${original.video.index}]${videoFilters(original.rate)},`, outputHash: expectedHash, frames: Number(candidate.video.nb_read_frames) })
}
