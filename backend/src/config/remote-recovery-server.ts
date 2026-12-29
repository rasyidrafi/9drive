import { workerRecoveryPolicy } from './recovery.js'

export function remoteRecoveryServerConfig() {
  return {
    workerId: process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID,
    tasks: process.env.MEDIA_RECOVERY_REMOTE_TASKS,
  }
}

export function remoteRecoveryRoot() { return process.env.MEDIA_RECOVERY_DIRECTORY }
export function remoteRecoveryPolicy() { return workerRecoveryPolicy(process.env) }
export function remoteRecoveryTlsPaths() {
  return { cert: process.env.MEDIA_RECOVERY_TLS_CERT, key: process.env.MEDIA_RECOVERY_TLS_KEY }
}
