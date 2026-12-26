import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { encodeWebp, renderHeif } from './image-decode.js'
import { checkAbort, inspectImage, isWebp } from './image-source.js'
import type { RenderOptions } from './render-options.js'

export { PREVIEW_EDGE } from './image-source.js'
export const PREVIEW_NAME = 'preview.webp'
export type RenderImageResult = { state: 'ready' | 'original'; image?: string }

const MAX_OUTPUT_BYTES = 8_388_608
const TEMP_NAME_RANDOM_BYTES = 8

async function publish(outputDir: string, { data, signal }: { data: Buffer; signal: AbortSignal }): Promise<void> {
  checkAbort(signal)
  await mkdir(outputDir, { recursive: true, mode: 0o700 })
  checkAbort(signal)
  const destination = path.join(outputDir, PREVIEW_NAME)
  const nonce = randomBytes(TEMP_NAME_RANDOM_BYTES).toString('hex')
  const temporary = path.join(outputDir, `.${PREVIEW_NAME}.${process.pid}-${nonce}.tmp`)
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600, signal })
    checkAbort(signal)
    await rename(temporary, destination)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

export async function renderImage(
  input: string,
  { outputDir, signal }: RenderOptions,
): Promise<RenderImageResult> {
  const source = await inspectImage(input, signal)
  if (!source) return { state: 'original' }
  checkAbort(signal)
  const { kind, metadata } = source
  let output: Buffer
  try {
    output = kind === 'heif'
      ? await renderHeif(input, { orientation: metadata?.orientation, signal })
      : await encodeWebp(input, { orientation: 1, signal })
  } catch {
    checkAbort(signal)
    return { state: 'original' }
  }
  checkAbort(signal)

  if (output.length > MAX_OUTPUT_BYTES || !isWebp(output)) {
    return { state: 'original' }
  }

  await publish(outputDir, { data: output, signal })
  return { state: 'ready', image: PREVIEW_NAME }
}
