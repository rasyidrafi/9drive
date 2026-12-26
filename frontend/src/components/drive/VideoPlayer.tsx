import { useVideoPlayerSession } from './video-player-lifecycle'
import { PlayerSessionView } from './video-player-view'
import type { VideoPlayerProps } from './video-player-utils'
import './video-player.css'

export type { VideoPlayerProps }
export { readVideoSettings, resumePosition, bandwidthCapIndex, resolveVideoAsset, googlePreviewUrl } from './video-player-utils'

// WHY: Remount on a file/user identity change, but not when a private capability is refreshed.
export default function VideoPlayer(props: VideoPlayerProps) {
  const identity = JSON.stringify([props.accountId ?? '', props.resumeKey ?? props.src])
  return <PlayerSession key={identity} {...props} />
}

function PlayerSession(props: VideoPlayerProps) {
  const session = useVideoPlayerSession(props)
  return <PlayerSessionView session={session} />
}
