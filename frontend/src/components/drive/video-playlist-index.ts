import type { PlaybackIndex, VideoTier } from '@/lib/video-index'

const segmentDigits = 4
const header = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS']

export function segmentName(height: number, index: number) {
  return `${height}p-segment-${String(index).padStart(segmentDigits, '0')}.m4s`
}

function variantPlaylist({ height, durations }: VideoTier) {
  const lines = [...header, '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MEDIA-SEQUENCE:1',
    `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durations))}`, `#EXT-X-MAP:URI="${height}p-init.mp4"`]
  for (const [index, seconds] of durations.entries()) {
    lines.push(`#EXTINF:${seconds},`, segmentName(height, index + 1))
  }
  return [...lines, '#EXT-X-ENDLIST', ''].join('\n')
}

function masterPlaylist(tiers: VideoTier[]) {
  const lines = [...header]
  for (const { bandwidth, average, width, actualHeight, height, codecs } of tiers) {
    const format = codecs === undefined ? '' : `,CODECS="${codecs}"`
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(bandwidth, average)},AVERAGE-BANDWIDTH=${average},RESOLUTION=${width}x${actualHeight}${format}`,
      `${height}p-playlist.m3u8`)
  }
  return [...lines, ''].join('\n')
}

export function indexedPlaylists(url: string, index?: PlaybackIndex) {
  if (!index?.variants || !/\/files\/preview\/[^/]+\/master\.m3u8$/.test(url)) return
  const playlists = new Map<string, string>([[url, masterPlaylist(index.variants)]])
  for (const tier of index.variants) {
    playlists.set(new URL(`${tier.height}p-playlist.m3u8`, url).href, variantPlaylist(tier))
  }
  return playlists
}
