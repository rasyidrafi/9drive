import { Monitor, Smartphone } from 'lucide-react'

export type Position = { horizontal: number; vertical: number }
export type ImageSize = { src: string; width: number; height: number }

const desktop = { id: 'desktop', label: 'Desktop', ratio: 1.62, Icon: Monitor } as const
const mobile = { id: 'mobile', label: 'Mobile', ratio: 1.43, Icon: Smartphone } as const
export const previews = [desktop, mobile]
export type Preview = (typeof previews)[number]['id']

const MIN_CROP_TRAVEL = 0.000001
const PERCENT_SCALE = 100
const TENTHS_PER_PERCENT = 10
export const CENTER_POSITION = { horizontal: 0.5, vertical: 0.5 }

export function clamp(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : CENTER_POSITION.horizontal
}

export function percent(value: number) {
  return value * PERCENT_SCALE
}

export function sliderPercent(value: number) {
  return Math.round(value * (PERCENT_SCALE * TENTHS_PER_PERCENT)) / TENTHS_PER_PERCENT
}

export function getCropGeometry(size: ImageSize | null, preview: Preview) {
  const { ratio } = preview === 'desktop' ? desktop : mobile
  const imageRatio = size ? size.width / size.height : 1
  const frameWidth = size ? Math.min(1, ratio / imageRatio) : 1
  const frameHeight = size ? Math.min(1, imageRatio / ratio) : 1
  const travelX = 1 - frameWidth
  const travelY = 1 - frameHeight
  const canMoveX = travelX > MIN_CROP_TRAVEL
  const canMoveY = travelY > MIN_CROP_TRAVEL
  return {
    imageRatio,
    frameWidth,
    frameHeight,
    travelX,
    travelY,
    canMoveX,
    canMoveY,
    adjustable: canMoveX || canMoveY,
  }
}

export type CropGeometry = ReturnType<typeof getCropGeometry>
