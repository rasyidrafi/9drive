import type { FragmentLoaderContext, HlsConfig, Loader, LoaderStats } from 'hls.js'
import type { PlaybackIndex } from '@/lib/video-index'
import { segmentReader } from './video-segment-window'

const bitMilliseconds = 8000
type Load = Parameters<Loader<FragmentLoaderContext>['load']>

function loaded(stats: LoaderStats, bytes: number) {
  stats.loading.end = performance.now()
  stats.loaded = stats.total = bytes
  stats.bwEstimate = bytes * bitMilliseconds / Math.max(1, stats.loading.end - stats.loading.start)
}

export function fragmentLoader(Base: HlsConfig['loader'], { url, playback }: { url: string; playback: PlaybackIndex }) {
  const read = segmentReader(url, playback)
  const FragmentBase = Base as unknown as new (config: HlsConfig) => Loader<FragmentLoaderContext>
  return class extends FragmentBase {
    private cancel?: (notify: boolean) => void

    abort() {
      if (this.cancel) this.cancel(true)
      else super.abort()
    }

    destroy() {
      this.cancel?.(false)
      super.destroy()
    }

    load(...args: Load) {
      const [context, config, callbacks] = args
      if ((context.rangeEnd ?? 0) > 0 || context.responseType !== 'arraybuffer') {
        super.load(...args)
        return
      }
      const controller = new AbortController()
      const stats = this.stats
      this.context = context
      stats.loading.start = stats.loading.first = performance.now()
      const timer = setTimeout(() => {
        this.cancel?.(false)
        callbacks.onTimeout(stats, context, null)
      }, config.timeout)
      this.cancel = notify => {
        this.cancel = undefined
        clearTimeout(timer)
        controller.abort()
        stats.aborted = true
        if (notify) callbacks.onAbort?.(stats, context, null)
      }
      void read(context.url, controller.signal).then(data => {
        if (controller.signal.aborted) return
        clearTimeout(timer)
        this.cancel = undefined
        if (!data) {
          stats.loading.start = stats.loading.first = 0
          super.load(...args)
          return
        }
        loaded(stats, data.byteLength)
        callbacks.onProgress?.(stats, context, data, null)
        callbacks.onSuccess({ url: context.url, data }, stats, context, null)
      }, () => {
        if (controller.signal.aborted) return
        clearTimeout(timer)
        this.cancel = undefined
        callbacks.onError({ code: 0, text: 'Video segment unavailable' }, context, null, stats)
      })
    }
  }
}
