import { fullscreenFeature, type PlayerTarget, videoFeatures } from '@videojs/core/dom'
import { createPlayer } from '@videojs/react'

// WHY: Keep the fullscreen element mounted when navigation replaces the current skin.
function viewerTarget(target: PlayerTarget) {
  const host = target.container?.closest<HTMLElement>('.media-player-host')
  return host ? { ...target, container: host } : target
}

const viewerFullscreen: typeof fullscreenFeature = {
  ...fullscreenFeature,
  state: context => fullscreenFeature.state({ ...context, target: () => viewerTarget(context.target()) }),
  attach: context => fullscreenFeature.attach?.({ ...context, target: viewerTarget(context.target) }),
}

export const { Player: VideoPlayer } = createPlayer({
  features: videoFeatures.map(feature => feature === fullscreenFeature ? viewerFullscreen : feature),
  displayName: 'VideoPlayer',
})
