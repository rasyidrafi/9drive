import type { IncomingMessage } from 'node:http'
import { prisma } from '../../config/prisma.js'
import { mediaGrants } from '../media/types.js'
import { parseProcessingGrants } from '../workers/processing-admin-workers.js'
import { tokenHash } from '../workers/runtime.js'
import type { Cover } from './contract.js'
import { targetKey, type IngressOptions, type Worker } from './ingress-types.js'

const bearerPrefix = 'Bearer '
const builtin = new Set(['builtin', '00000000-0000-4000-8000-000000000002'])
const fields = { id: true, userId: true, credentialHash: true, grants: true, processingGrants: true } as const
export function single(req: IncomingMessage, name: 'authorization' | 'content-length' | 'content-type' | 'x-worker-lease') {
  const headers = req.headersDistinct
  const values = name === 'authorization' ? headers.authorization : name === 'content-length' ? headers['content-length'] :
    name === 'content-type' ? headers['content-type'] : headers['x-worker-lease']
  return values?.length === 1 ? values[0] : undefined
}
export function allows(worker: Worker, cover: Cover) {
  if (worker.userId !== cover.target.userId) return false
  if (cover.task === 'image.thumbnail' || cover.task === 'video.thumbnail') return mediaGrants(worker.grants).includes(cover.task)
  return parseProcessingGrants(worker.processingGrants).includes(cover.task)
}
function sameCover(left: Cover | undefined, right: Cover) {
  return left !== undefined && left.revision === right.revision && targetKey(left.target) === targetKey(right.target) &&
    left.task === right.task && JSON.stringify(left.artifact.receipt) === JSON.stringify(right.artifact.receipt)
}
export class IngressAuth {
  constructor(private readonly options: IngressOptions, private readonly stopped: () => boolean) {}
  async authenticate(req: IncomingMessage): Promise<Worker | null> {
    const authorization = single(req, 'authorization')
    if (!authorization?.startsWith(bearerPrefix)) return null
    const token = authorization.slice(bearerPrefix.length)
    if (!/^[\x21-\x7e]{1,512}$/.test(token)) return null
    const hash = tokenHash(token)
    const row = await prisma.registeredWorker.findFirst({
      where: { id: { in: [...this.options.settings.workers].filter(id => !builtin.has(id)) }, credentialHash: hash,
        status: 'active', managedKey: null, user: { status: 'active' } }, select: fields,
    })
    return row?.credentialHash === hash && this.options.settings.workers.has(row.id) && !builtin.has(row.id)
      ? { ...row, credentialHash: row.credentialHash } : null
  }
  private enabled(worker: Worker, cover: Cover) {
    return !this.stopped() && this.options.settings.workers.has(worker.id) && !builtin.has(worker.id) &&
      this.options.settings[cover.target.kind].write
  }
  async current(worker: Worker, cover: Cover) {
    if (!this.enabled(worker, cover)) return false
    const [fresh] = await this.options.resolve([cover.target])
    if (!sameCover(fresh, cover)) return false
    const row = await prisma.registeredWorker.findFirst({
      where: { id: worker.id, userId: worker.userId, credentialHash: worker.credentialHash,
        status: 'active', managedKey: null, user: { status: 'active' } }, select: fields,
    })
    return !this.stopped() && row?.id === worker.id && row.userId === worker.userId &&
      row.credentialHash === worker.credentialHash && allows({ ...row, credentialHash: row.credentialHash }, cover)
  }
}
