import { useEffect, useState } from 'react'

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

export function useStoryboard(url?: string): string | undefined {
  const [result, setResult] = useState<{ source: string; blob: string }>()
  useEffect(() => {
    if (url === undefined || url === '') return
    const controller = new AbortController()
    let blob: string | undefined
    void (async () => {
      try {
        const base = new URL(url, window.location.href).href
        const response = await fetch(base, { credentials: 'same-origin', signal: controller.signal })
        if (!response.ok) return
        const text = rewriteStoryboard(await response.text(), base)
        if (controller.signal.aborted) return
        blob = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }))
        setResult({ source: url, blob })
      } catch { /* WHY: Storyboards are optional. */ }
    })()
    return () => { controller.abort(); if (blob !== undefined) URL.revokeObjectURL(blob) }
  }, [url])
  return result && result.source === url ? result.blob : undefined
}
