import type { Request } from 'express'

export function readWorkerLease(req: Request): string | undefined {
  const proofs = req.headersDistinct['x-worker-lease']
  return proofs?.length === 1 ? proofs[0] : undefined
}
