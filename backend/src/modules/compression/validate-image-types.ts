export type Density = { horizontal: number; vertical: number }
export type ImageFacts = { exif: boolean; icc: boolean; xmp: boolean }
export type PngFacts = ImageFacts & { density?: Density }
export type WebpFacts = ImageFacts & { frames: number; lossless: boolean }
export type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp'
