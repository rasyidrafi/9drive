import { useCallback, useState } from 'react'

function aspectRatio(width: number, height: number) {
  let divisor = width
  let remainder = height
  while (remainder) [divisor, remainder] = [remainder, divisor % remainder]
  return `${width / divisor}:${height / divisor}`
}

export function useImageDimensions(key: string) {
  const [image, setImage] = useState<{ key: string; dimensions: string }>()
  const measureOriginal = useCallback(({ naturalWidth: width, naturalHeight: height }: HTMLImageElement) => {
    if (width && height) setImage({ key, dimensions: `${width} × ${height} · ${aspectRatio(width, height)}` })
  }, [key])
  return { measureOriginal, dimensions: image?.key === key ? image.dimensions : undefined }
}
