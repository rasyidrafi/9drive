export function remoteRecoveryServerConfig() {
  return {
    workerId: process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID,
    tasks: process.env.MEDIA_RECOVERY_REMOTE_TASKS,
  }
}

export function remoteRecoveryTlsPaths() {
  return { cert: process.env.MEDIA_RECOVERY_TLS_CERT, key: process.env.MEDIA_RECOVERY_TLS_KEY }
}

const defaultCoordinatorPort = 9417
const firstUserPort = 1024
const lastPort = 65535

export function recoveryCoordinatorPort() {
  const port = Number(process.env.MEDIA_RECOVERY_COORDINATOR_PORT ?? defaultCoordinatorPort)
  if (!Number.isInteger(port) || port < firstUserPort || port > lastPort) throw new Error('Invalid recovery coordinator port')
  return port
}
