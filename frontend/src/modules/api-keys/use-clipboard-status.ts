import { useState } from 'react'
import { useToast } from '@/components/ui/toast'

export function useClipboardStatus() {
  const { toast, notify } = useToast()
  const [status, setStatus] = useState('')

  async function copy(value: string, { label, failure }: { label: string; failure?: string }) {
    setStatus('')
    try {
      await navigator.clipboard.writeText(value)
      notify(`${label} copied.`)
    } catch {
      setStatus(
        failure ?? `Could not copy ${label.toLowerCase()}. Select the text to copy it manually.`,
      )
    }
  }

  return { status, copy, toast }
}
