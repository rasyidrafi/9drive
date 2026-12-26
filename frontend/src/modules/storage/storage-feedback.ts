import { useToast } from '@/components/ui/toast'

export type Feedback = { text: string; error?: boolean }

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

export function useStorageToast() {
  const { toast, notify } = useToast()
  function report(feedback: Feedback | null) {
    if (feedback) notify(feedback.text, feedback.error)
  }
  return { toast, report }
}
