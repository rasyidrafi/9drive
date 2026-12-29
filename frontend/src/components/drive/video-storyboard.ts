import { useEffect, useState } from 'react'

import { readBrowserArtifact, type BrowserArtifact } from '@/lib/browser-artifact'
import { webpDimensions } from '@/lib/thumbnail-webp'
import type { StoryboardGrid, PreviewAssets } from '@/lib/video-index'

const maxSpriteBytes = 4_194_304
const timeoutMs = 15_000
const timeStart = 11
const timeEnd = 23
const maxStoryboardLength = 1_048_576

export function rewriteStoryboard(text: string, url: string): string {
  if (text.length > maxStoryboardLength || !text.startsWith('WEBVTT')) throw new Error('Invalid storyboard')
  return text.split(/\r?\n/).map(line => {
    if (!line || line === 'WEBVTT' || /^\d{2,}:\d{2}:\d{2}\.\d{3} --> \d{2,}:\d{2}:\d{2}\.\d{3}$/.test(line)) return line
    const cue = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*\.webp)(#xywh=\d+,\d+,\d+,\d+)$/.exec(line)
    if (!cue || cue[1].includes('..')) throw new Error('Invalid storyboard cue')
    return new URL(cue[1], url).href + cue[2]
  }).join('\n')
}

type Storyboard = { grid?: StoryboardGrid; sprite?: BrowserArtifact }

function timestamp(ms: number) {
  return new Date(ms).toISOString().slice(timeStart, timeEnd)
}

export function storyboardCues(grid: StoryboardGrid, sprite: string) {
  const { tileCount, intervalMs, durationMs, columns, width, height } = grid
  const lines = ['WEBVTT', '']
  for (let index = 0; index < tileCount; index++) {
    const start = index * intervalMs
    const end = Math.min(start + intervalMs, durationMs)
    lines.push(`${timestamp(start)} --> ${timestamp(end)}`,
      `${sprite}#xywh=${index % columns * width},${Math.floor(index / columns) * height},${width},${height}`, '')
  }
  return lines.join('\n')
}

async function spriteFor({ grid, sprite }: Storyboard, signal: AbortSignal) {
  if (!grid || !sprite) return
  const data = await readBrowserArtifact(sprite, { signal, limit: maxSpriteBytes })
  const blob = new Blob([data], { type: 'image/webp' })
  const dimensions = await webpDimensions(blob)
  if (dimensions?.width === grid.width * grid.columns &&
    dimensions.height === grid.height * Math.ceil(grid.tileCount / grid.columns)) return blob
  return
}

async function checkedCues(base: string, signal: AbortSignal) {
  const response = await fetch(base, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal })
  if (!response.ok) throw new Error('Storyboard unavailable')
  return rewriteStoryboard(await response.text(), base)
}

export function useStoryboard(url?: string, { playback, spriteGrant: sprite }: PreviewAssets = {}): string | undefined {
  const grid = playback?.grid
  const [result, setResult] = useState<{ source: string; grid?: StoryboardGrid; blob: string }>()
  useEffect(() => {
    if (url === undefined || url === '') return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    let image: string | undefined
    let blob: string | undefined
    void (async () => {
      try {
        const base = new URL(url, window.location.href).href
        const sheet = await spriteFor({ grid, sprite }, controller.signal).catch(() => undefined)
        controller.signal.throwIfAborted()
        if (sheet) image = URL.createObjectURL(sheet)
        const text = grid ? storyboardCues(grid, image ?? new URL('storyboard.webp', base).href) :
          await checkedCues(base, controller.signal)
        controller.signal.throwIfAborted()
        blob = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }))
        setResult({ source: url, grid, blob })
      } catch { /* WHY: Storyboards are optional. */ }
      finally { clearTimeout(timeout) }
    })()
    return () => {
      controller.abort()
      clearTimeout(timeout)
      if (image !== undefined) URL.revokeObjectURL(image)
      if (blob !== undefined) URL.revokeObjectURL(blob)
    }
  }, [url, grid, sprite])
  return result && result.source === url && result.grid === grid ? result.blob : undefined
}
