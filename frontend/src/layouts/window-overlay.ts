type Overlay = EventTarget & { readonly visible: boolean; getTitlebarAreaRect(): DOMRect }

// The available title bar can change without a window resize (OS buttons, zoom or app menu).
export function watchWindowOverlay(
  overlay = (navigator as Navigator & { windowControlsOverlay?: Overlay }).windowControlsOverlay,
  root = document.documentElement,
) {
  function update() {
    if (!overlay?.visible) {
      delete root.dataset.titlebar
      return
    }
    const { width } = overlay.getTitlebarAreaRect()
    root.dataset.titlebar = width >= 860 ? 'wide' : width >= 410 ? 'split' : 'narrow'
  }
  update()
  overlay?.addEventListener('geometrychange', update)
  return () => {
    overlay?.removeEventListener('geometrychange', update)
    delete root.dataset.titlebar
  }
}
