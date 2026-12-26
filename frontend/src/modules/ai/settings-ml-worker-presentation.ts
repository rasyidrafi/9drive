import type { WorkerAction, WorkerStatus } from './machine-learning'

export function workerStatusLabel(status: WorkerStatus): string {
  switch (status) {
    case 'pending':
      return 'Pending enrollment'
    case 'active':
      return 'Active'
    case 'paused':
      return 'Paused'
    case 'revoked':
      return 'Revoked'
  }
}

export function workerActionLabel(action: WorkerAction): string {
  switch (action) {
    case 'paused':
      return 'Pause worker'
    case 'active':
      return 'Activate worker'
    case 'revoked':
      return 'Revoke worker'
  }
}
