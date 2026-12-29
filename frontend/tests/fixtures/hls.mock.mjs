export default class Hls {
  static DefaultConfig = { loader: class {} }
  static isSupported() { return true }
  static Events = { MANIFEST_PARSED: 'manifest', LEVEL_SWITCHED: 'switch', ERROR: 'error' }
  static ErrorTypes = { NETWORK_ERROR: 'network' }
  levels = [360, 480, 720].map(height => ({ height, width: height * 2, bitrate: height * 1000 }))
  manualLevel = -1
  events = {}
  on(event, handler) { this.events[event] = handler }
  set nextLevel(index) { this.manualLevel = index }
  loadSource(url) { this.url = url }
  attachMedia(video) { video.engine = this; this.events.manifest() }
  destroy() { this.destroyed = true }
}
