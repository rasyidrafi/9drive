export default class Hls {
  static DefaultConfig = { loader: class {}, fragLoadPolicy: { default: {
    timeoutRetry: { maxNumRetry: 4 }, errorRetry: { maxNumRetry: 6 },
  } } }
  static isSupported() { return true }
  static Events = { MANIFEST_PARSED: 'manifest', LEVEL_SWITCHED: 'switch', ERROR: 'error' }
  static ErrorTypes = { NETWORK_ERROR: 'network' }
  levels = [720, 1080].map(height => ({ height, width: Math.round(height * 16 / 9), bitrate: height * 1000 }))
  manualLevel = -1
  events = {}
  on(event, handler) { this.events[event] = handler }
  set loadLevel(index) { this.manualLevel = index }
  startLoad(position) { this.startedAt = position }
  set currentLevel(index) { this.manualLevel = index }
  loadSource(url) { this.url = url }
  attachMedia(video) { video.engine = this; this.events.manifest() }
  destroy() { this.destroyed = true }
}
