import type { HlsConfig, Loader, LoaderCallbacks, PlaylistLoaderContext } from 'hls.js'

const flatResource = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/
const maxPlaylistLength = 1_048_576
const simpleTags = new Set(['#EXTM3U', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-ENDLIST', '#EXT-X-PLAYLIST-TYPE:VOD'])

function safeTag(line: string): boolean {
  const map = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)
  if (map) return flatResource.test(map[1]) && !map[1].includes('..')
  if (line.startsWith('#EXTINF:')) {
    const duration = line.slice('#EXTINF:'.length).split(',')[0].split('.')
    return line.includes(',') && duration.length <= 2 && duration.every(part => /^\d+$/.test(part))
  }
  return simpleTags.has(line) || /^#EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE):\d+$/.test(line) ||
    /^#EXT-X-STREAM-INF:[A-Za-z0-9=.,"-]+$/.test(line)
}

export function safePlaylist(text: unknown): boolean {
  if (typeof text !== 'string' || text.length > maxPlaylistLength || !text.startsWith('#EXTM3U')) return false
  return text.split(/\r?\n/).every(line => {
    if (!line) return true
    if (!line.startsWith('#')) return flatResource.test(line) && !line.includes('..')
    return safeTag(line)
  })
}

export function playlistLoader(Base: HlsConfig['loader'], playlists?: Map<string, string>) {
  const PlaylistBase = Base as unknown as new (config: HlsConfig) => Loader<PlaylistLoaderContext>
  return class extends PlaylistBase {
    private disposed = false

    abort() { this.disposed = true; super.abort() }
    destroy() { this.disposed = true; super.destroy() }

    load(...args: Parameters<Loader<PlaylistLoaderContext>['load']>) {
      const [context, config, callbacks] = args
      const data = playlists?.get(context.url)
      if (data !== undefined && safePlaylist(data)) {
        this.context = context
        const stats = this.stats
        stats.loading.start = performance.now()
        queueMicrotask(() => {
          if (this.disposed) return
          stats.loaded = stats.total = data.length
          stats.loading.first = stats.loading.end = performance.now()
          callbacks.onSuccess({ url: context.url, data }, stats, context, null)
        })
        return
      }
      super.load(context, config, {
        ...callbacks,
        onSuccess: (...successArgs: Parameters<LoaderCallbacks<PlaylistLoaderContext>['onSuccess']>) => {
          const [response, stats, loadedContext, networkDetails] = successArgs
          if (!safePlaylist(response.data)) {
            callbacks.onError({ code: 0, text: 'Unsafe playlist' }, loadedContext, networkDetails, stats)
            return
          }
          callbacks.onSuccess({ ...response, url: context.url }, stats, loadedContext, networkDetails)
        },
      })
    }
  }
}
