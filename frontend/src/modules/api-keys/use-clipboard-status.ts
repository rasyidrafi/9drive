import { useState } from 'react'

export function useClipboardStatus() {
  const [status, setStatus] = useState('')

  async function copy(value: string, { label, failure }: { label: string; failure?: string }) {
    setStatus('')
    try {
      await navigator.clipboard.writeText(value)
      setStatus(`${label} copied.`)
    } catch {
      setStatus(
        failure ?? `Could not copy ${label.toLowerCase()}. Select the text to copy it manually.`,
      )
    }
  }

  return { status, copy }
}
