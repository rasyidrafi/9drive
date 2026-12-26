import type { Dimensions } from './thumbnail-webp.ts'

export type CacheResource = { url: string; revoke(): void }

type ResourceOptions = {
  createUrl?: (blob: Blob) => string
  revokeUrl?: (url: string) => void
}

type StoreLimits = { maxBytes: number; maxEntries: number }

const RGBA_BYTES_PER_PIXEL = 4

function objectResource(url: string, revokeUrl: ResourceOptions['revokeUrl']): CacheResource {
  return {
    url,
    revoke() {
      if (revokeUrl === undefined) URL.revokeObjectURL(url)
      else revokeUrl(url)
    },
  }
}

export function createObjectResource(
  blob: Blob,
  { createUrl, revokeUrl }: ResourceOptions,
): CacheResource {
  if (createUrl === undefined) return objectResource(URL.createObjectURL(blob), revokeUrl)
  return objectResource(createUrl(blob), revokeUrl)
}

export function fitsProfile(dimensions: Dimensions | null, edge: number): dimensions is Dimensions {
  return (
    dimensions !== null &&
    dimensions.width > 0 &&
    dimensions.height > 0 &&
    dimensions.width <= edge &&
    dimensions.height <= edge
  )
}

export function decodedReservationBytes(blob: Blob, dimensions: Dimensions): number {
  return blob.size + dimensions.width * dimensions.height * RGBA_BYTES_PER_PIXEL
}

export function isReservableBytes(bytes: number, { maxBytes, maxEntries }: StoreLimits): boolean {
  return Number.isSafeInteger(bytes) && bytes <= maxBytes && maxEntries >= 1
}
