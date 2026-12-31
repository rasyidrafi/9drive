import type { Asset } from './validate.js'
import { runProcess } from './validate-video-process.js'
import { averageRate, decoderList, fpsFilter, maxDurationSeconds, maxVideoLongSide, maxVideoShortSide, outputFps, videoFrameBudget } from './video-policy.js'
import { unsafe } from './validate-io.js'

// WHY: Sniff media bytes, not names. No playlist, concat, device, network or file protocols.
const demuxers = 'mov,matroska,webm,avi,asf,flv,mpeg,mpegts,mpegvideo,m4v,h264,hevc,obu,ogg,rm,ivf,mjpeg,dv,mxf,nut,wtv,vc1,h263,yuv4mpegpipe'
const decoders = [decoderList, 'mpeg1video,mpeg2video,mpeg4,h263,h263p,flv,msmpeg4v2,msmpeg4v3,wmv1,wmv2,wmv3,vc1,theora,vp6,vp6f,vp8,libvpx,libvpx-vp9',
  'mjpeg,mjpegb,jpeg2000,dvvideo,prores,dnxhd,rawvideo,ffv1,huffyuv,rv30,rv40,png,qtrle,cfhd,tscc,indeo5,camstudio,zlib',
  'ac3,eac3,dca,mp2,mp2float,vorbis,libvorbis,wmav1,wmav2,wmapro,aac_latm,amrnb,amrwb,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le,pcm_u8,pcm_mulaw,pcm_alaw,adpcm_ima_wav'].join(',')
export const maxReport = 1_048_576
// WHY: Synthesize absent presentation timestamps from decode order without discarding corrupt packets.
export const input = ['-fflags', '+genpts', '-v', 'error', '-max_alloc', '67108864', '-protocol_whitelist', 'pipe', '-format_whitelist', demuxers,
  '-codec_whitelist', decoders, '-max_streams', '32', '-threads', '2', '-max_pixels', '35389440', '-i', 'pipe:0']
export const streams = 'stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,nb_read_packets,nb_read_frames:stream_disposition=attached_pic:format=duration'
const scale = `scale=w='min(iw,if(gte(iw,ih),${maxVideoLongSide},${maxVideoShortSide}))':h='min(ih,if(gte(iw,ih),${maxVideoShortSide},${maxVideoLongSide}))':force_original_aspect_ratio=decrease:force_divisible_by=2`

export type Track = { codec_type: string; codec_name: string; index: number; width: number; height: number; duration?: string
  avg_frame_rate: string; r_frame_rate: string; nb_read_packets?: string; nb_read_frames?: string; disposition?: { attached_pic?: number } }
export type Movie = { video: Track; audio: Track | undefined; rate: number; duration: number; hash: string }
export class MovieLimit extends Error {}

export async function movie(asset: Asset, signal: AbortSignal): Promise<Movie> {
  const report = await runProcess({ program: 'ffprobe', args: [...input, '-count_packets',
    '-show_entries', streams, '-of', 'json'], assets: [asset], signal, outputLimit: maxReport })
  return readMovie(report.stdout, report.hashes[0])
}

export function readMovie(stdout: string, hash: string): Movie {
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

export function videoFilters(rate: number) {
  const filters = ['bwdif=mode=send_frame:deint=interlaced', scale, 'setsar=1', 'format=yuv420p']
  if (rate > outputFps) filters.unshift(fpsFilter)
  return filters.join(',')
}
