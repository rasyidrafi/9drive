import {
  type Dispatch,
  type FormEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import type { CompressionTask, CompressionWorker } from './compression'
import {
  buildCompressionRoutingPayload,
  isCompressionRoutingDirty,
  parseCompressionRoutingResponse,
  validateCompressionRoutingDraft,
  withCompressionRoutingMode,
  withCompressionRoutingWorker,
  type CompressionRouting,
  type CompressionRoutingMode,
} from './compression-routing'

type RoutingQuery = { revision: number }

export function useCompressionRouting() {
  const [revision, setRevision] = useState(0)
  const query = useMemo<RoutingQuery>(() => ({ revision }), [revision])
  const [data, setData] = useState<CompressionRouting | null>(null)
  const [settled, setSettled] = useState<{ query: RoutingQuery; error: string } | null>(null)
  const reload = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<unknown>('/compression/routing', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((result) => {
        if (controller.signal.aborted) return
        const routing = parseCompressionRoutingResponse(result)
        if (routing === null) {
          setSettled({ query, error: 'Could not read compression routing.' })
          return
        }
        setData(routing)
        setSettled({ query, error: '' })
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setSettled({
          query,
          error: errorMessage(reason, 'Could not load compression routing.'),
        })
      })
    return () => controller.abort()
  }, [query])

  const loading = settled?.query !== query
  const error = loading ? '' : settled.error
  return {
    data,
    setData,
    loading,
    error,
    readBlocked: loading || error !== '',
    reload,
  }
}

type RoutingEditorOptions = {
  saved: CompressionRouting
  setSaved: Dispatch<SetStateAction<CompressionRouting | null>>
  workers: readonly CompressionWorker[]
  readBlocked: boolean
}

export function useCompressionRoutingEditor({
  saved,
  setSaved,
  workers,
  readBlocked,
}: RoutingEditorOptions) {
  const [edit, setEdit] = useState<{
    draft: CompressionRouting
    base: CompressionRouting
  } | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const draft =
    edit !== null && (edit.base === saved || isCompressionRoutingDirty(edit.draft, edit.base))
      ? edit.draft
      : buildCompressionRoutingPayload(saved)
  const dirty = isCompressionRoutingDirty(draft, saved)
  const disabled = saving || readBlocked

  function changeMode(task: CompressionTask, mode: CompressionRoutingMode) {
    setFeedback(null)
    setEdit({
      draft: withCompressionRoutingMode({ draft, task, mode }),
      base: saved,
    })
  }

  function changeWorker(task: CompressionTask, workerId: string) {
    setFeedback(null)
    setEdit({
      draft: withCompressionRoutingWorker({ draft, task, workerId }),
      base: saved,
    })
  }

  function reset() {
    setEdit(null)
    setFeedback(null)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (disabled || !dirty) return
    const result = validateCompressionRoutingDraft({ draft, workers })
    if (typeof result === 'string') {
      setFeedback({ text: result, error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const response = await apiFetch<unknown>('/compression/routing', {
        method: 'PATCH',
        body: JSON.stringify({
          routing: buildCompressionRoutingPayload(result),
        }),
      })
      const parsed = parseCompressionRoutingResponse(response)
      if (!parsed) throw new Error('Could not confirm routing. Refresh to check the saved settings.')
      setSaved(parsed)
      setEdit(null)
      setFeedback({ text: 'Compression routing saved.' })
    } catch (reason) {
      setFeedback({
        text: errorMessage(
          reason,
          'Could not save compression routing. Refresh to check the current settings.',
        ),
        error: true,
      })
    } finally {
      setSaving(false)
    }
  }

  return {
    draft,
    dirty,
    feedback,
    saving,
    disabled,
    changeMode,
    changeWorker,
    reset,
    save,
  }
}
