import { setTimeout as delay } from 'node:timers/promises'
import { remoteRecoveryClientConfig } from './config/remote-recovery-client.js'
import { cleanupRemoteScratch, runRemoteAttempt } from './modules/recovery/remote-client.js'
import { checkRecoverySandbox } from './modules/recovery/sandbox.js'

const config = await remoteRecoveryClientConfig()
const retryDelayMs = 2_000
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  await cleanupRemoteScratch(config.root)
  await checkRecoverySandbox(controller.signal)
  while (!controller.signal.aborted) {
    let worked = false
    try { worked = await runRemoteAttempt({ ...config, signal: controller.signal }) } catch {
      console.error('Remote recovery attempt failed')
    }
    if (!worked) await delay(retryDelayMs, undefined, { signal: controller.signal }).catch(() => undefined)
  }
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
}
