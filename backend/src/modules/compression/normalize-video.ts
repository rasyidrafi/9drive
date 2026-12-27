import { verifySimilarity } from './validate-video.js'
import { verifyConvertedAudio } from './validate-audio.js'
import type { Asset } from './validate.js'
import { decodeView } from './validate-video-container.js'
import { runProcess, webmInput } from './validate-video-process.js'
import { averageRate, decoderList, fpsFilter, maxDurationSeconds, outputFps, videoFrameBudget } from './video-policy.js'
import { unsafe } from './validate-io.js'

// WHY: Sniff media bytes, not names. No playlist, concat, device, network or file protocols.
const demuxers = 'mov,matroska,webm,avi,asf,flv,mpeg,mpegts,mpegvideo,m4v,h264,hevc,obu,ogg,rm,ivf,mjpeg,dv,mxf,nut,wtv,vc1,h263,yuv4mpegpipe'
const decoders = [decoderList, 'mpeg1video,mpeg2video,mpeg4,h263,h263p,flv,msmpeg4v2,msmpeg4v3,wmv1,wmv2,wmv3,vc1,theora,vp6,vp6f,vp8,libvpx,libvpx-vp9',
  'mjpeg,mjpegb,jpeg2000,dvvideo,prores,dnxhd,rawvideo,ffv1,huffyuv,rv30,rv40,png,qtrle,cfhd,tscc,indeo5,camstudio,zlib',
  'ac3,eac3,dca,mp2,mp2float,vorbis,libvorbis,wmav1,wmav2,wmapro,aac_latm,amrnb,amrwb,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le,pcm_u8,pcm_mulaw,pcm_alaw,adpcm_ima_wav'].join(',')
const maxReport = 1_048_576
const input = ['-v', 'error', '-max_alloc', '67108864', '-protocol_whitelist', 'pipe', '-format_whitelist', demuxers,
  '-codec_whitelist', decoders, '-max_streams', '32', '-threads', '2', '-max_pixels', '35389440', '-i', 'pipe:0']
const streams = 'stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,nb_read_packets,nb_read_frames:stream_disposition=attached_pic:format=duration'
const scale = "scale=w='min(iw,if(gte(iw,ih),3840,2160))':h='min(ih,if(gte(iw,ih),2160,3840))':force_original_aspect_ratio=decrease:force_divisible_by=2"
const durationTolerance = 0.15

type Track = { codec_type: string; codec_name: string; index: number; width: number; height: number; duration?: string
  avg_frame_rate: string; r_frame_rate: string; nb_read_packets?: string; nb_read_frames?: string; disposition?: { attached_pic?: number } }
type Movie = { video: Track; audio: Track | undefined; rate: number; duration: number; hash: string }
export class MovieLimit extends Error {}

async function movie(asset: Asset, signal: AbortSignal): Promise<Movie> {
  const report = await runProcess({ program: 'ffprobe', args: [...input, '-count_packets',
    '-show_entries', streams, '-of', 'json'], assets: [asset], signal, outputLimit: maxReport })
  return readMovie(report.stdout, report.hashes[0])
}

function readMovie(stdout: string, hash: string): Movie {
  const data = JSON.parse(stdout) as { streams: Track[]; format: { duration?: string } }
  const video = data.streams.find(track => track.codec_type === 'video' && track.disposition?.attached_pic !== 1)
  const audio = data.streams.find(track => track.codec_type === 'audio')
  if (!video || !Number.isSafeInteger(video.index) || video.width <= 0 || video.height <= 0) unsafe()
  if (audio && !Number.isSafeInteger(audio.index)) unsafe()
  const duration = Number(data.format.duration ?? video.duration ?? 0)
  return movieTiming({ video, audio, hash, duration })
}

function movieTiming(info: Omit<Movie, 'rate'>): Movie {
  const { video, duration } = info
  if (duration > maxDurationSeconds || Number(video.duration) > maxDurationSeconds) throw new MovieLimit()
  if (Number(video.nb_read_packets) > videoFrameBudget(video.width, video.height)) unsafe()
  const rate = averageRate(video.avg_frame_rate) || averageRate(video.r_frame_rate)
  if (!rate) unsafe()
  return { ...info, rate }
}

function videoFilters(rate: number) {
  const filters = ['bwdif=mode=send_frame:deint=interlaced', scale, 'setsar=1', 'format=yuv420p']
  if (rate > outputFps) filters.unshift(fpsFilter)
  return filters.join(',')
}

function conversionArgs({ video, audio, rate }: Movie) {
  return ['-nostdin', '-xerror', '-filter_threads', '1', ...input, '-map', `0:${video.index}`,
    ...(audio ? ['-map', `0:${audio.index}`, '-c:a', 'libopus', '-b:a', '96k', '-vbr', 'on', '-ac', '2', '-ar', '48000'] : []),
    '-map_metadata', '-1', '-map_chapters', '-1', '-vf', videoFilters(rate), '-fps_mode', 'passthrough',
    '-c:v', 'libaom-av1', '-threads:v', '2', '-row-mt', '1', '-cpu-used', '5', '-crf', '30', '-b:v', '0', '-f', 'webm']
}

export async function normalizeVideo(source: Asset, { signal, output }: { signal: AbortSignal; output: string }) {
  const view = await decodeView(source, signal)
  const original = await movie(view, signal)
  const result = await runProcess({ program: 'ffmpeg', args: [...conversionArgs(original), '-fs', String(source.size), '-n', output],
    assets: [view], signal, outputLimit: maxReport })
  if (result.stderr.trim() || result.hashes[0] !== original.hash) unsafe()
}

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
