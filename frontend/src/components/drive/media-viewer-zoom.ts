import { useState } from 'react'

export const zoomStep = 0.5
export const maxZoom = 4

export function zoomFromKey(key: string, zoom: number) {
  switch (key) {
    case '0':
      return 1
    case '-':
      return zoom - zoomStep
    case '+':
    case '=':
      return zoom + zoomStep
    default:
      return undefined
  }
}

export function useViewerZoom(mediaKey: string) {
  const [scale, setScale] = useState({ id: mediaKey, value: 1 })
  const zoom = scale.id === mediaKey ? scale.value : 1
  function resize(value: number) {
    setScale({ id: mediaKey, value: Math.max(1, Math.min(maxZoom, value)) })
  }
  return { zoom, resize }
}
