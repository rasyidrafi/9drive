export type MediaDimensions = { width: number; height: number }

const MAX_MEDIA_AXIS = 100_000

export function mediaDimensions(width: number, height: number): MediaDimensions | undefined {
  if (![width, height].every(axis => Number.isInteger(axis) && axis > 0 && axis <= MAX_MEDIA_AXIS)) return undefined
  return { width, height }
}

export function parseMediaDimensions(raw: string | undefined) {
  const match = /^(\d{1,6})x(\d{1,6})$/.exec(raw ?? '')
  return match ? mediaDimensions(Number(match[1]), Number(match[2])) : undefined
}
