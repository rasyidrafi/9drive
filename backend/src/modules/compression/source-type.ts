import type { CompressionTask } from './policy.js'

const mediaType = /^(image|video)\/[a-z0-9][a-z0-9.+_-]*$/
// WHY: Queue the user's request while trusted content verification is still pending.
const imageHint = /\.(?:jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|dib|ico|jfif|jpe|jps|jp2|j2k|j2c|jls|ppm|pgm|pbm|pcx|qoi|dds|apng|avifs|heics|heifs)$/i
const videoHint = /\.(?:mp4|mov|m4v|webm|mkv|avi|mpe?g|mts|m2ts|3gp|3g2|3gpp2?|ts|m2v|mpv|mpe|vob|ogv|flv|f4v|asf|wmv|qt|rm|rmvb|ivf|dv|mxf|nut|wtv|mjp(?:eg|g)|h26[345]|hevc|av1|obu|y4m|vc1)$/i

export function compressionTaskFor(mime: string, name = ''): CompressionTask | null {
  const type = mime.split(';')[0].trim().toLowerCase()
  if (type === 'application/octet-stream') {
    if (imageHint.test(name)) return 'image.compress'
    if (videoHint.test(name)) return 'video.compress'
  }
  if (!mediaType.test(type) || type.startsWith('image/svg')) return null
  return type.startsWith('image/') ? 'image.compress' : 'video.compress'
}
