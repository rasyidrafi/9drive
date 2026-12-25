import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'

type Hook = (tx: Prisma.TransactionClient, userId: string, fileId: string) => Promise<void>
interface Hooks { delayAi: Hook; retireAi: Hook }
let hooks: Hooks | undefined
export function installDependencies(extension: Hooks) { hooks = extension }
export const delayAi: Hook = async (...args) => { await hooks?.delayAi(...args) }
export const retireAi: Hook = async (tx, userId, fileId) => {
  if (hooks) return hooks.retireAi(tx, userId, fileId)
  if (await tx.aiJob.count({ where: { fileId } })) {
    throw new HttpError(409, 'COMPRESSION_AI_DISABLED', 'Enable AI maintenance to retire existing results before replacement.')
  }
}
