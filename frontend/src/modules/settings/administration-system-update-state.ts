import { useVisited } from './settings-panel'
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage } from '@/modules/storage/storage-feedback'

export type UpdatePhase = 'idle' | 'starting' | 'running' | 'success' | 'failure' | 'unknown'

export const UPDATE_TITLES = new Map<UpdatePhase, string>([
  ['idle', 'System update'],
  ['starting', 'Starting system update'],
  ['running', 'System update in progress'],
  ['success', 'System update complete'],
  ['failure', 'System update failed'],
  ['unknown', 'System update status unknown'],
])

const UPDATE_TIMEOUT_MS = 300_000
const UPDATE_POLL_INTERVAL_MS = 2_000
export const LOG_FOLLOW_DISTANCE = 24
const FAILED_LOG = /^=== System Update (?:Failed|Aborted)\b/im
const COMPLETED_LOG = /^=== System Update Completed\b/im
const INITIATING_LOG = /^Initiating update\.\.\./m

function syncedUpdatePhase(log: string, timedOut: boolean): UpdatePhase | null {
  if (FAILED_LOG.test(log)) return 'failure'
  if (COMPLETED_LOG.test(log)) return 'success'
  if (timedOut) return null
  return INITIATING_LOG.test(log) ? 'running' : 'idle'
}

function terminalUpdatePhase(log: string): 'failure' | 'success' | null {
  if (FAILED_LOG.test(log)) return 'failure'
  if (COMPLETED_LOG.test(log)) return 'success'
  return null
}

function useLatestUpdateLog(options: {
  active: boolean; running: boolean; timedOut: boolean; attempt: number; localOutput: RefObject<boolean>
  setChecking: Dispatch<SetStateAction<boolean>>; setReadError: Dispatch<SetStateAction<boolean>>
  setCanUpdate: Dispatch<SetStateAction<boolean | null>>; setLog: Dispatch<SetStateAction<string>>
  setPhase: Dispatch<SetStateAction<UpdatePhase>>
}) {
  const { active, running, timedOut, attempt, localOutput, setChecking, setReadError, setCanUpdate, setLog, setPhase } = options
  useEffect(() => {
    if (!active || running) return
    const controller = new AbortController()
    const { signal } = controller
    setChecking(true)
    setReadError(false)
    void apiFetch<{ canUpdate: boolean; log: string }>('/system/update-log', { signal }).then(result => {
      if (signal.aborted) return
      setCanUpdate(result.canUpdate)
      // WHY: Direct updates and start failures have no server log. Keep their local output.
      if (localOutput.current) return
      const output = result.log === 'No update history found.' ? '' : result.log.trim()
      setLog(output)
      const nextPhase = syncedUpdatePhase(output, timedOut)
      if (nextPhase !== null) setPhase(nextPhase)
    }).catch(() => {
      if (!signal.aborted) setReadError(true)
    }).finally(() => {
      if (!signal.aborted) setChecking(false)
    })
    return () => controller.abort()
  }, [active, running, timedOut, attempt, localOutput, setChecking, setReadError, setCanUpdate, setLog, setPhase])
}

function useUpdatePolling(options: {
  phase: UpdatePhase; setLog: Dispatch<SetStateAction<string>>; setRetries: Dispatch<SetStateAction<number>>
  setPhase: Dispatch<SetStateAction<UpdatePhase>>
}) {
  const { phase, setLog, setRetries, setPhase } = options
  useEffect(() => {
    if (phase !== 'running') return
    const controller = new AbortController()
    const start = Date.now()
    let timer: number | undefined

    async function poll() {
      try {
        const data = await apiFetch<{ log: string }>('/system/update-log', { signal: controller.signal })
        if (controller.signal.aborted) return
        setLog(data.log)
        setRetries(0)
        const nextPhase = terminalUpdatePhase(data.log)
        if (nextPhase !== null) { setPhase(nextPhase); return }
      } catch {
        if (controller.signal.aborted) return
        setRetries((attempt) => attempt + 1)
      }
      if (Date.now() - start >= UPDATE_TIMEOUT_MS) setPhase('unknown')
      else timer = window.setTimeout(() => void poll(), UPDATE_POLL_INTERVAL_MS)
    }

    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [phase, setLog, setRetries, setPhase])
}

function useStartUpdate(options: {
  canUpdate: boolean | null; checking: boolean; readError: boolean; running: boolean; phase: UpdatePhase
  localOutput: RefObject<boolean>; followLog: RefObject<boolean>; setLog: Dispatch<SetStateAction<string>>
  setRetries: Dispatch<SetStateAction<number>>; setPhase: Dispatch<SetStateAction<UpdatePhase>>
}) {
  const { canUpdate, checking, readError, running, phase, localOutput, followLog, setLog, setRetries, setPhase } = options
  return async function startUpdate() {
    if (canUpdate !== true || checking || readError || running || phase === 'unknown') return
    followLog.current = true
    localOutput.current = true
    setLog('Starting system update…')
    setRetries(0)
    setPhase('starting')
    try {
      const result = await apiFetch<{ message: string; stdout?: string; stderr?: string }>('/system/update', { method: 'POST' })
      setLog([result.message, result.stdout, result.stderr].filter(Boolean).join('\n\n'))
      localOutput.current = 'stdout' in result
      setPhase(localOutput.current ? 'success' : 'running')
    } catch (reason) {
      setLog(errorMessage(reason, 'Could not start the system update.'))
      setPhase('failure')
    }
  }
}

export function useSystemUpdate(active: boolean) {
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [canUpdate, setCanUpdate] = useState<boolean | null>(null)
  const [checking, setChecking] = useState(true)
  const [readError, setReadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [log, setLog] = useState('')
  const [retries, setRetries] = useState(0)
  const localOutput = useRef(false)
  const followLog = useRef(true)
  const timedOut = phase === 'unknown'
  const running = phase === 'starting' || phase === 'running'

  const visited = useVisited(active)
  useLatestUpdateLog({ active: visited, running, timedOut, attempt, localOutput, setChecking, setReadError, setCanUpdate, setLog, setPhase })
  useUpdatePolling({ phase, setLog, setRetries, setPhase })
  const startUpdate = useStartUpdate({ canUpdate, checking, readError, running, phase, localOutput, followLog, setLog, setRetries, setPhase })

  function refresh() {
    localOutput.current = false
    setAttempt((value) => value + 1)
  }

  const shouldFollowLog = useCallback(() => followLog.current, [])
  const setFollowLog = useCallback((follow: boolean) => { followLog.current = follow }, [])
  return { phase, canUpdate, checking, readError, log, retries, running, timedOut, startUpdate, refresh, shouldFollowLog, setFollowLog }
}
