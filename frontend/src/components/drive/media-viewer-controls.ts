import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

type Panel = 'Subtitles' | 'Settings'

const subtitleTrackKeys = new WeakMap<TextTrack, number>()
let nextSubtitleTrackKey = 0

export function subtitleTrackKey(track: TextTrack) {
  const existing = subtitleTrackKeys.get(track)
  if (existing !== undefined) return existing
  const key = nextSubtitleTrackKey++
  subtitleTrackKeys.set(track, key)
  return key
}

export function useSkinSlots(
  nativeRef: RefObject<HTMLVideoElement | null>,
  hasThumbnailAction: boolean,
) {
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
  const [contextMenu, setContextMenu] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setToolbar(
      nativeRef.current
        ?.closest('.video-skin')
        ?.querySelector<HTMLElement>('.video-controls-primary') ?? null,
    )
  }, [nativeRef])

  // WHY: The packaged skin registers authored menu items but exposes no slot.
  useLayoutEffect(() => {
    if (!hasThumbnailAction) {
      setContextMenu(null)
      return
    }
    const skin = nativeRef.current?.closest('.video-skin')
    if (!skin) return
    const selector = '.media-context-menu-content[role="menu"]'
    const menu = skin.querySelector<HTMLElement>(selector)
    let observer: MutationObserver | undefined
    const Observer = skin.ownerDocument.defaultView?.MutationObserver
    if (menu) setContextMenu(menu)
    else if (Observer) {
      observer = new Observer(() => {
        const found = skin.querySelector<HTMLElement>(selector)
        if (!found) return
        setContextMenu(found)
        observer?.disconnect()
      })
      observer.observe(skin, { childList: true, subtree: true })
    }
    return () => {
      observer?.disconnect()
      setContextMenu(null)
    }
  }, [nativeRef, hasThumbnailAction])
  return { toolbar, contextMenu }
}

export function useControlPopup() {
  const [panel, setPanel] = useState<Panel | null>(null)
  const buttons = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const id = useId()
  useEffect(() => {
    if (!panel) return
    popup.current
      ?.querySelector<HTMLElement>(':scope > div:not([hidden]) :is(select, button, a)')
      ?.focus({ preventScroll: true })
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
  return { panel, setPanel, buttons, popup, trigger, id }
}

export function forwardSkinMenuKey(
  event: ReactKeyboardEvent<HTMLButtonElement>,
  menu: HTMLElement,
) {
  // WHY: The portal does not bubble through Video.js's React menu tree.
  const KeyboardEvent = menu.ownerDocument.defaultView?.KeyboardEvent
  if (!KeyboardEvent) return
  event.stopPropagation()
  const forwarded = new KeyboardEvent('keydown', {
    key: event.key,
    code: event.code,
    bubbles: true,
    cancelable: true,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    metaKey: event.metaKey,
    repeat: event.repeat,
  })
  if (!menu.dispatchEvent(forwarded)) event.preventDefault()
}

const playbackRateStep = 0.25
const maxPresetPlaybackRate = 2
const playbackRatePresets = Array.from(
  { length: maxPresetPlaybackRate / playbackRateStep },
  (_item, index) => (index + 1) * playbackRateStep,
)

export function playbackRateOptions(rate: number) {
  return Array.from(new Set([...playbackRatePresets, rate])).sort((left, right) => left - right)
}
