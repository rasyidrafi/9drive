import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { AlbumFile } from './api'

const TILE_GAP_PX = 8
const MASONRY_ROW_PX = 8
const MIN_TILE_WIDTH_PX = 144
const MAX_MIN_TILE_WIDTH_PX = 216
const TARGET_COLUMNS_AT_MID_WIDTH = 4

export function albumColumnMetrics(width: number) {
  const minTileWidth = Math.min(MAX_MIN_TILE_WIDTH_PX, Math.max(MIN_TILE_WIDTH_PX, width / TARGET_COLUMNS_AT_MID_WIDTH))
  const columns = Math.max(1, Math.floor((width + TILE_GAP_PX) / (minTileWidth + TILE_GAP_PX)))
  return { columns, tileWidth: (width - (columns - 1) * TILE_GAP_PX) / columns }
}

export function albumTileStyle(file: AlbumFile | undefined, tileWidth: number | undefined): CSSProperties {
  const width = file?.mediaWidth
  const height = file?.mediaHeight
  const aspectRatio = width != null && height != null && width > 0 && height > 0 ? width / height : 1
  return {
    aspectRatio,
    gridRowEnd: tileWidth === undefined ? undefined : `span ${Math.ceil((tileWidth / aspectRatio + TILE_GAP_PX) / MASONRY_ROW_PX)}`,
  }
}

export function useAlbumMasonry() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const album = ref.current
    if (album === null) return
    setWidth(album.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const entry = entries.at(0)
      if (entry !== undefined) setWidth(entry.contentRect.width)
    })
    observer.observe(album)
    return () => observer.disconnect()
  }, [])
  const metrics = width > 0 ? albumColumnMetrics(width) : undefined
  return { ref, metrics }
}
