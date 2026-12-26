import type { SyntheticEvent } from 'react'
import {
  ambientHeight,
  ambientWidth,
  layerRanks,
  type StageMediaState,
  type StageRefs,
} from './media-viewer-stage-state'

type LayerTarget = {
  image: HTMLImageElement
  src: string
  layerRank: number
  refs: StageRefs
  state: StageMediaState
}

function failLayer({ image, src, layerRank, refs, state }: LayerTarget) {
  if (refs.stopped.current || !image.isConnected || image.getAttribute('src') !== src) return
  if (layerRank === layerRanks.thumbnail) {
    state.setThumb('')
    state.setThumbReady(false)
  } else if (layerRank === layerRanks.medium) {
    state.setPreview('')
    state.setPreviewReady(false)
    state.setMediumFailed(true)
  } else {
    state.setOriginalReady(false)
    state.setOriginalFailed(true)
  }
}

async function decodeLayer({ image, src, layerRank, refs, state }: LayerTarget) {
  const expected = image.getAttribute('src')
  try {
    await image.decode()
  } catch {
    failLayer({ image, src, layerRank, refs, state })
    return
  }
  if (refs.stopped.current || !image.isConnected || image.getAttribute('src') !== expected) return
  if (layerRank >= refs.paintedRank.current) {
    refs.paintedRank.current = layerRank
    refs.ambient.current?.getContext('2d')?.drawImage(image, 0, 0, ambientWidth, ambientHeight)
  }
  if (layerRank === layerRanks.thumbnail) state.setThumbReady(true)
  else if (layerRank === layerRanks.medium) state.setPreviewReady(true)
  else {
    state.setOriginalReady(true)
    state.setOriginalFailed(false)
  }
}

export function imageLayerEvents({
  src,
  layerRank,
  refs,
  state,
}: {
  src: string
  layerRank: number
  refs: StageRefs
  state: StageMediaState
}) {
  return {
    onLoad: (event: SyntheticEvent<HTMLImageElement>) => {
      void decodeLayer({
        image: event.currentTarget,
        src,
        layerRank,
        refs,
        state,
      }).catch(() => undefined)
    },
    onError: (event: SyntheticEvent<HTMLImageElement>) => {
      failLayer({
        image: event.currentTarget,
        src,
        layerRank,
        refs,
        state,
      })
    },
  }
}
