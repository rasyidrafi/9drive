export function remoteTransferServerConfig() {
  return {
    workerId: process.env.TRANSFER_REMOTE_WORKER_ID,
    tasks: process.env.TRANSFER_REMOTE_TASKS,
  }
}

export function remoteTransferTlsPaths() {
  return { cert: process.env.TRANSFER_TLS_CERT, key: process.env.TRANSFER_TLS_KEY }
}

const defaultCoordinatorPort = 9417
const firstUserPort = 1024
const lastPort = 65535

export function transferCoordinatorPort() {
  const port = Number(process.env.TRANSFER_COORDINATOR_PORT ?? defaultCoordinatorPort)
  if (!Number.isInteger(port) || port < firstUserPort || port > lastPort) throw new Error('Invalid transfer coordinator port')
  return port
}
