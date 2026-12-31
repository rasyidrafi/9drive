import { Select } from '@/components/ui/select'
import { usePlayer, Video, VideoSkin } from '@videojs/react/video'
import {
  type ComponentPropsWithRef,
  type ReactNode,
  type RefObject,
  useEffect,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import '@videojs/react/video/skin.css'
import { VideoPlayer } from './video-player-fullscreen'
import { Captions, Crop, Download, ImagePlus, RotateCcw, Settings } from 'lucide-react'
import {
  forwardSkinMenuKey,
  playbackRateOptions,
  subtitleTrackKey,
  useControlPopup,
  useSkinSlots,
} from './media-viewer-controls'
import { type ThumbnailAction, thumbnailActionLabels } from './video-thumbnail'

function AudioTracks() {
  const tracks = usePlayer((state) => state.audioTrackList)
  const select = usePlayer((state) => state.selectAudioTrack)
  // WHY: Video.js can render before its audio track list is initialized.
  if (!Array.isArray(tracks) || tracks.length < 2) return null
  return (
    <label>
      Audio track{' '}
      <Select variant="bare" width="full"
        value={tracks.find((track) => track.enabled)?.id ?? ''}
        onChange={(event) => select(event.currentTarget.value)}
      >
        {tracks.map((track, index) => (
          <option key={track.id} value={track.id}>
            {track.label || track.language || `Track ${index + 1}`}
          </option>
        ))}
      </Select>
    </label>
  )
}

function SubtitleTracks({ nativeRef }: { nativeRef: MediaControlsProps['nativeRef'] }) {
  const [captions, setCaptions] = useState<TextTrack[]>([])
  const [selected, setSelected] = useState(-1)
  useEffect(() => {
    const element = nativeRef.current
    const tracks = element && 'textTracks' in element ? element.textTracks : undefined
    const update = () => {
      const next = Array.from(tracks ?? []).filter(
        (track) => track.kind === 'captions' || track.kind === 'subtitles',
      )
      setCaptions(next)
      setSelected(next.findIndex((track) => track.mode === 'showing'))
    }
    update()
    if (!tracks?.addEventListener) return
    const events = ['addtrack', 'removetrack', 'change']
    events.forEach((name) => tracks.addEventListener(name, update))
    return () => events.forEach((name) => tracks.removeEventListener(name, update))
  }, [nativeRef])
  if (!captions.length) return null
  return (
    <label>
      Track{' '}
      <Select variant="bare" width="full"
        value={selected}
        onChange={(event) => {
          const selected = Number(event.currentTarget.value)
          setSelected(selected)
          captions.forEach((track, index) => {
            track.mode = index === selected ? 'showing' : 'disabled'
          })
        }}
      >
        <option value={-1}>Off</option>
        {captions.map((track, index) => (
          <option value={index} key={subtitleTrackKey(track)}>
            {track.label || track.language || `Track ${index + 1}`}
          </option>
        ))}
      </Select>
    </label>
  )
}

type MediaControlsProps = {
  video?: ComponentPropsWithRef<'video'>
  surface?: ReactNode
  onRateChange?: (rate: number) => void
  title: string
  downloadUrl?: string
  onDownloadOriginal?: () => void
  children: ReactNode
  subtitleTools: ReactNode
  nativeRef: RefObject<HTMLVideoElement | HTMLCanvasElement | null>
  rate: number
  overlay: ReactNode
  timeline: ReactNode
  onThumbnailAction?: (action: ThumbnailAction) => void
}

function ControlButtons({
  controls,
  floating,
  subtitles,
}: {
  subtitles: boolean
  controls: ReturnType<typeof useControlPopup>
  floating: boolean
}) {
  const { panel, setPanel, buttons, trigger, id } = controls
  return (
    <div ref={buttons} className={`folio-video-actions${floating ? ' is-floating' : ''}`}>
      {(['Subtitles', 'Settings'] as const).filter(name => subtitles || name !== 'Subtitles').map((name) => {
        const Icon = name === 'Subtitles' ? Captions : Settings
        return (
          <button
            key={name}
            type="button"
            className="media-button"
            aria-label={name}
            title={name}
            aria-expanded={panel === name}
            aria-controls={id}
            onClick={(event) => {
              trigger.current = event.currentTarget
              setPanel(panel === name ? null : name)
            }}
          >
            <Icon className="media-button-icon" aria-hidden="true" />
          </button>
        )
      })}
    </div>
  )
}

function thumbnailActionIcon(action: ThumbnailAction) {
  if (action === 'frame') return ImagePlus
  if (action === 'position') return Crop
  return RotateCcw
}

function ThumbnailContextMenu({
  contextMenu,
  onAction,
}: {
  contextMenu: HTMLElement
  onAction: (action: ThumbnailAction) => void
}) {
  return createPortal(
    <>
      <hr
        className="media-menu-separator media-context-menu-separator"
        style={{ marginInline: 0, borderTopWidth: 0, borderInlineWidth: 0 }}
      />
      {thumbnailActionLabels.map(([action, label]) => {
        const Icon = thumbnailActionIcon(action)
        return (
          <button
            key={action}
            type="button"
            role="menuitem"
            className="media-menu-item media-context-menu-item"
            onKeyDown={(event) => forwardSkinMenuKey(event, contextMenu)}
            onClick={() => onAction(action)}
          >
            <Icon className="media-context-menu-icon" aria-hidden="true" />
            {label}
          </button>
        )
      })}
    </>,
    contextMenu,
  )
}

function PlaybackSpeed({ rate, nativeRef, onRateChange }: Pick<MediaControlsProps, 'rate' | 'nativeRef' | 'onRateChange'>) {
  return (
    <label>
      Playback speed{' '}
      <Select variant="bare" width="full"
        value={rate}
        onChange={(event) => {
          const value = Number(event.currentTarget.value)
          if (onRateChange) onRateChange(value)
          else if (nativeRef.current && 'playbackRate' in nativeRef.current) nativeRef.current.playbackRate = value
        }}
      >
        {playbackRateOptions(rate).map((value) => (
          <option key={value} value={value}>
            {value}×
          </option>
        ))}
      </Select>
    </label>
  )
}

function ControlPopup({
  controls,
  props,
}: {
  controls: ReturnType<typeof useControlPopup>
  props: MediaControlsProps
}) {
  const { popup, id, panel, setPanel, trigger } = controls
  const { rate, nativeRef, children, onThumbnailAction, downloadUrl, onDownloadOriginal, title, subtitleTools } = props
  function chooseThumbnail(action: ThumbnailAction) {
    setPanel(null)
    trigger.current?.focus({ preventScroll: true })
    onThumbnailAction?.(action)
  }
  return (
    <div
      ref={popup}
      id={id}
      className="folio-video-popup"
      hidden={!panel}
      role="group"
      aria-label={panel ?? undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <strong>{panel}</strong>
      <div hidden={panel !== 'Settings'}>
        <PlaybackSpeed rate={rate} nativeRef={nativeRef} onRateChange={props.onRateChange} />
        {props.video && <AudioTracks />}
        {children}
        {onThumbnailAction && (
          <div className="folio-video-thumbnail-actions">
            {thumbnailActionLabels.map(([action, label]) => (
              <button key={action} type="button" onClick={() => chooseThumbnail(action)}>
                {label}
              </button>
            ))}
          </div>
        )}
        {onDownloadOriginal ? <button type="button" onClick={onDownloadOriginal}>
          Download original <Download size={16} />
        </button> : downloadUrl !== undefined && <a href={downloadUrl} download={title} referrerPolicy="no-referrer">
          Download original <Download size={16} />
        </a>}
      </div>
      <div hidden={panel !== 'Subtitles'}>
        {panel === 'Subtitles' && <SubtitleTracks nativeRef={nativeRef} />}
        {subtitleTools}
      </div>
    </div>
  )
}

export default function MediaControls(props: MediaControlsProps) {
  const { video, title, nativeRef, onThumbnailAction, overlay, timeline } = props
  const controls = useControlPopup()
  const { toolbar, contextMenu } = useSkinSlots(nativeRef, onThumbnailAction !== undefined)
  const [timelineSlot, setTimelineSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const skin = nativeRef.current?.closest<HTMLElement>('.video-skin')
    if (!skin) return
    setTimelineSlot(skin.querySelector('.media-time-slider'))
    const dialog = skin.closest('dialog.media-viewer[open]')
    if (dialog && !document.activeElement?.closest('.media-details, input, textarea, select, [contenteditable]')) {
      skin.focus({ preventScroll: true })
    }
  }, [nativeRef])
  const actions = <ControlButtons subtitles={video !== undefined} controls={controls} floating={!toolbar} />
  return (
    <VideoPlayer>
      <VideoSkin className="folio-video-media" aria-label={title}>
        {video ? <Video {...video} /> : props.surface}
        {overlay}
        {timelineSlot ? createPortal(timeline, timelineSlot) : null}
        {toolbar ? createPortal(actions, toolbar) : actions}
        {contextMenu && onThumbnailAction && (
          <ThumbnailContextMenu contextMenu={contextMenu} onAction={onThumbnailAction} />
        )}
        <ControlPopup controls={controls} props={props} />
      </VideoSkin>
    </VideoPlayer>
  )
}
