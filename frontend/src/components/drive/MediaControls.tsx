import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { VideoPlayer, VideoSkin, Video, usePlayer } from '@videojs/react/video'
import '@videojs/react/video/skin.css'
import { Captions, Crop, Download, ImagePlus, RotateCcw, Settings } from 'lucide-react'
import { thumbnailActionLabels, type ThumbnailAction } from './video-thumbnail'

type Panel = 'Subtitles' | 'Settings'

function AudioTracks() {
  const tracks = usePlayer(state => state.audioTrackList)
  const select = usePlayer(state => state.selectAudioTrack)
  if (!tracks || tracks.length < 2) return null
  return <label>Audio track <select value={tracks.find(t => t.enabled)?.id ?? ''}
    onChange={event => select(event.currentTarget.value)}>
    {tracks.map((t, i) => <option key={t.id} value={t.id}>{t.label || t.language || `Track ${i + 1}`}</option>)}
  </select></label>
}

function SubtitleTracks({ video }: { video: HTMLVideoElement | null }) {
  const [, refresh] = useState(0)
  const tracks = video?.textTracks
  useEffect(() => {
    if (!tracks?.addEventListener) return
    const update = () => refresh(n => n + 1)
    const events = ['addtrack', 'removetrack', 'change']
    events.forEach(name => tracks.addEventListener(name, update))
    return () => events.forEach(name => tracks.removeEventListener(name, update))
  }, [tracks])
  const captions = Array.from(tracks ?? []).filter(t => t.kind === 'captions' || t.kind === 'subtitles')
  if (!captions.length) return null
  return <label>Track <select value={captions.findIndex(t => t.mode === 'showing')} onChange={event => {
    const selected = Number(event.currentTarget.value)
    captions.forEach((track, i) => { track.mode = i === selected ? 'showing' : 'disabled' })
  }}>
    <option value={-1}>Off</option>
    {captions.map((track, i) => <option value={i} key={i}>{track.label || track.language || `Track ${i + 1}`}</option>)}
  </select></label>
}

/** Keep Video.js in charge of playback, gestures, thumbnails and control visibility. */
export default function MediaControls({ video, title, downloadUrl, children, subtitleTools, nativeRef, rate, onThumbnailAction }: {
  video: ComponentPropsWithRef<'video'>; title: string; downloadUrl: string; children: ReactNode
  subtitleTools: ReactNode; nativeRef: RefObject<HTMLVideoElement | null>; rate: number
  onThumbnailAction?: (action: ThumbnailAction) => void
}) {
  const [panel, setPanel] = useState<Panel | null>(null)
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
  const [contextMenu, setContextMenu] = useState<HTMLElement | null>(null)
  const buttons = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const id = useId()

  // The packaged skin has no toolbar slot. Keep an in-player fallback if its markup changes.
  useLayoutEffect(() => {
    setToolbar(nativeRef.current?.closest('.video-skin')?.querySelector<HTMLElement>('.video-controls-primary') ?? null)
  }, [nativeRef])

  // The packaged skin has no menu slot. Authored role=menuitem buttons placed in
  // its menu are registered by Video.js for keyboard navigation and dismissal.
  useLayoutEffect(() => {
    if (!onThumbnailAction) { setContextMenu(null); return }
    const skin = nativeRef.current?.closest('.video-skin')
    if (!skin) return
    let observer: MutationObserver | undefined
    const findMenu = () => {
      const menu = skin.querySelector<HTMLElement>('.media-context-menu-content[role="menu"]')
      if (!menu) return
      setContextMenu(menu)
      observer?.disconnect()
    }
    findMenu()
    if (!skin.querySelector('.media-context-menu-content[role="menu"]')) {
      const Observer = skin.ownerDocument.defaultView?.MutationObserver
      if (Observer) {
        observer = new Observer(findMenu)
        observer.observe(skin, { childList: true, subtree: true })
      }
    }
    return () => { observer?.disconnect(); setContextMenu(null) }
  }, [nativeRef, !!onThumbnailAction])

  useEffect(() => {
    if (!panel) return
    popup.current?.querySelector<HTMLElement>(':scope > div:not([hidden]) :is(select, button, a)')?.focus({ preventScroll: true })
    function outside(event: Event) {
      const target = event.target as Node
      if (!popup.current?.contains(target) && !buttons.current?.contains(target)) setPanel(null)
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setPanel(null)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [panel])

  const actions = <div ref={buttons} className={`folio-video-actions${toolbar ? '' : ' is-floating'}`}>
    {(['Subtitles', 'Settings'] as const).map(name => {
      const Icon = name === 'Subtitles' ? Captions : Settings
      return <button key={name} type="button" className="media-button" aria-label={name} title={name}
        aria-expanded={panel === name} aria-controls={id} onClick={event => {
          trigger.current = event.currentTarget
          setPanel(panel === name ? null : name)
        }}><Icon className="media-button-icon" aria-hidden="true" /></button>
    })}
  </div>
  const icons = { frame: ImagePlus, position: Crop, restore: RotateCcw }
  function forwardMenuKey(event: React.KeyboardEvent<HTMLButtonElement>) {
    // Portal events follow the React tree, not the DOM tree containing Video.js's
    // MenuContent. Forward navigation to that content so its registered items
    // retain the skin's arrow keys, type-ahead, activation and Escape handling.
    const KeyboardEvent = contextMenu?.ownerDocument.defaultView?.KeyboardEvent
    if (!contextMenu || !KeyboardEvent) return
    event.stopPropagation()
    const forwarded = new KeyboardEvent('keydown', {
      key: event.key, code: event.code, bubbles: true, cancelable: true,
      ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, metaKey: event.metaKey,
      repeat: event.repeat,
    })
    if (!contextMenu.dispatchEvent(forwarded)) event.preventDefault()
  }
  return <VideoPlayer>
    <VideoSkin className="folio-video-media" aria-label={title}>
      <Video {...video} />
      {toolbar ? createPortal(actions, toolbar) : actions}
      {contextMenu && onThumbnailAction && createPortal(<>
        <div role="separator" className="media-menu-separator media-context-menu-separator" />
        {thumbnailActionLabels.map(([action, label]) => {
          const Icon = icons[action]
          return <button key={action} type="button" role="menuitem" className="media-menu-item media-context-menu-item"
            onKeyDown={forwardMenuKey} onClick={() => onThumbnailAction(action)}><Icon className="media-context-menu-icon" aria-hidden="true" />{label}</button>
        })}
      </>, contextMenu)}
      <div ref={popup} id={id} className="folio-video-popup" hidden={!panel} role="group" aria-label={panel ?? undefined}
        onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
        <strong>{panel}</strong>
        <div hidden={panel !== 'Settings'}>
          <label>Playback speed <select value={rate} onChange={event => {
            if (nativeRef.current) nativeRef.current.playbackRate = Number(event.currentTarget.value)
          }}>
            {Array.from(new Set([.25, .5, .75, 1, 1.25, 1.5, 1.75, 2, rate])).sort((a, b) => a - b).map(n =>
              <option key={n} value={n}>{n}×</option>)}
          </select></label>
          <AudioTracks />
          {children}
          {onThumbnailAction && <div className="folio-video-thumbnail-actions">
            {thumbnailActionLabels.map(([action, label]) => <button key={action} type="button" onClick={() => {
              setPanel(null)
              trigger.current?.focus({ preventScroll: true })
              onThumbnailAction(action)
            }}>{label}</button>)}
          </div>}
          <a href={downloadUrl} download={title} referrerPolicy="no-referrer">Download original <Download size={16} /></a>
        </div>
        <div hidden={panel !== 'Subtitles'}>
          {panel === 'Subtitles' && <SubtitleTracks video={nativeRef.current} />}
          {subtitleTools}
        </div>
      </div>
    </VideoSkin>
  </VideoPlayer>
}
