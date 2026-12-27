import {
  type Dispatch,
  type FormEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import type { ImageWorker, Task } from './machine-learning-workers'
import {
  buildAiRoutingPayload,
  isAiRoutingDirty,
  parseAiRoutingResponse,
  validateAiRoutingDraft,
  withAiRoutingMode,
  withAiRoutingWorker,
  type AiRouting,
  type AiRoutingMode,
} from './settings-ml-routing'
import { api } from './settings-ml-api'

type RoutingQuery = { revision: number }

export function useAiRouting() {
  const [revision, setRevision] = useState(0)
  const query = useMemo<RoutingQuery>(() => ({ revision }), [revision])
  const [data, setData] = useState<AiRouting | null>(null)
  const [settled, setSettled] = useState<{ query: RoutingQuery; error: string } | null>(null)
  const reload = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    void api
      .routing(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        const routing = parseAiRoutingResponse(result)
        if (routing === null) {
          setSettled({ query, error: 'Could not read AI routing.' })
          return
        }
        setData(routing)
        setSettled({ query, error: '' })
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setSettled({
          query,
          error: errorMessage(reason, 'Could not load AI routing.'),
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
  saved: AiRouting
  setSaved: Dispatch<SetStateAction<AiRouting | null>>
  workers: readonly ImageWorker[]
  builtinWorkerIds: readonly string[]
  readBlocked: boolean
}

export function useAiRoutingEditor({
  saved,
  setSaved,
  workers,
  builtinWorkerIds,
  readBlocked,
}: RoutingEditorOptions) {
  const [edit, setEdit] = useState<{
    draft: AiRouting
    base: AiRouting
  } | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const draft =
    edit !== null && (edit.base === saved || isAiRoutingDirty(edit.draft, edit.base))
      ? edit.draft
      : buildAiRoutingPayload(saved)
  const dirty = isAiRoutingDirty(draft, saved)
  const disabled = saving || readBlocked

  function changeMode(task: Task, mode: AiRoutingMode) {
    setFeedback(null)
    setEdit({
      draft: withAiRoutingMode({ draft, task, mode }),
      base: saved,
    })
  }

  function changeWorker(task: Task, workerId: string) {
    setFeedback(null)
    setEdit({
      draft: withAiRoutingWorker({ draft, task, workerId }),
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
    const result = validateAiRoutingDraft({ draft, workers, builtinWorkerIds })
    if (typeof result === 'string') {
      setFeedback({ text: result, error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const response = await api.saveRouting(buildAiRoutingPayload(result))
      const parsed = parseAiRoutingResponse(response)
      if (!parsed) {
        throw new Error('Could not confirm routing. Refresh to check the saved settings.')
      }
      setSaved(parsed)
      setEdit(null)
      setFeedback({ text: 'AI routing saved.' })
    } catch (reason) {
      setFeedback({
        text: errorMessage(
          reason,
          'Could not save AI routing. Refresh to check the current settings.',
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
