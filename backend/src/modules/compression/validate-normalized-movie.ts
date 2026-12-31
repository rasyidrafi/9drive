import { verifyConvertedAudio } from './validate-audio.js'
import type { Asset } from './validate.js'
import { validateSeiNals } from './validate-video-nals.js'
import { decodeView, inspectContainer } from './validate-video-container.js'
import { RESTRICTED_MOV_INPUT_ARGS, runProcess, webmInput } from './validate-video-process.js'
import { maxDurationSeconds, maxVideoLongSide, maxVideoShortSide, outputFps } from './video-policy.js'
import { unsafe } from './validate-io.js'
import { input, maxReport, movie, readMovie, streams, type Movie, type Track } from './movie-source.js'

const durationTolerance = 0.15

function checkTiming(original: Movie, candidate: Movie) {
  const { duration, rate } = candidate
  if (!(duration > 0) || rate > outputFps || duration > maxDurationSeconds + durationTolerance) unsafe()
  if (original.duration > 0 && Math.abs(original.duration - duration) > durationTolerance) unsafe()
  checkFrames(original, candidate)
}

function checkDimensions({ video: source }: Movie, { video: output }: Movie) {
  const long = Math.max(output.width, output.height)
  const short = Math.min(output.width, output.height)
  // WHY: A display rotation can swap the coded width and height.
  if (long > Math.min(maxVideoLongSide, Math.max(source.width, source.height)) ||
    short > Math.min(maxVideoShortSide, Math.min(source.width, source.height))) unsafe()
}

function checkFrames(original: Movie, candidate: Movie) {
  const { rate } = candidate
  const frames = Number(candidate.video.nb_read_frames)
  if (!Number.isSafeInteger(frames) || frames <= 0) unsafe()
  if (original.rate <= outputFps && frames !== Number(original.video.nb_read_packets)) unsafe()
  if (original.rate > outputFps && rate !== outputFps) unsafe()
}

async function checkMovieOutput({ output, signal, expectedHash }: MovieValidation) {
  const mp4 = output.mimeType === 'video/mp4'
  if (mp4) await inspectContainer({ asset: output, signal })
  const report = await runProcess({ program: 'ffprobe', assets: [output], signal, outputLimit: maxReport,
    args: ['-v', 'error', '-max_alloc', '67108864', ...(mp4 ? RESTRICTED_MOV_INPUT_ARGS : webmInput), '-i', 'pipe:0', '-count_frames',
      '-show_entries', `${streams}:stream=codec_tag_string,pix_fmt`, '-of', 'json'] })
  if (report.stderr.trim() || report.hashes[0] !== expectedHash) unsafe()
  const candidate = readMovie(report.stdout, expectedHash)
  checkTracks({ stdout: report.stdout, candidate, mp4 })
  if (mp4) await validateSeiNals({ asset: output, expectedHash, signal, hevc: candidate.video.codec_name === 'hevc' })
  return candidate
}

function checkTracks({ stdout, candidate, mp4 }: { stdout: string; candidate: Movie; mp4: boolean }) {
  const tracks = (JSON.parse(stdout) as { streams: Track[] }).streams
  if (tracks.length !== (candidate.audio ? 2 : 1)) unsafe()
  if (candidate.audio && candidate.audio.codec_name !== (mp4 ? 'aac' : 'opus')) unsafe()
  if (mp4) checkMp4Video(candidate.video)
  else if (candidate.video.codec_name !== 'av1') unsafe()
}

function checkMp4Video(video: Track & { codec_tag_string?: string; pix_fmt?: string }) {
  const hevc = video.codec_name === 'hevc'
  if ((!hevc && video.codec_name !== 'h264') || video.pix_fmt !== 'yuv420p' ||
      video.codec_tag_string !== (hevc ? 'hvc1' : 'avc1')) unsafe()
}

type MovieValidation = { source: Asset; output: Asset; signal: AbortSignal; expectedHash: string }
export async function verifyMovie(options: MovieValidation) {
  const { source, output, signal, expectedHash } = options
  const candidate = await checkMovieOutput(options)
  const view = await decodeView(source, signal)
  const original = await movie(view, signal)
  checkTiming(original, candidate)
  checkDimensions(original, candidate)
  if (Boolean(original.audio) !== Boolean(candidate.audio)) unsafe()
  if (original.audio) {
    await verifyConvertedAudio({ asset: view, hash: original.hash, args: input, track: original.audio.index },
      { asset: output, hash: expectedHash, signal })
  }
}
