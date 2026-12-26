import { HTTP } from '../../utils/http-status.js'
import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'

export type CompressionAiFileOptions = {
  tx: Prisma.TransactionClient
  userId: string
  fileId: string
}

type Hook = (options: CompressionAiFileOptions) => Promise<void>
type Hooks = { delayAi: Hook; retireAi: Hook }
let hooks: Hooks | undefined
export function installDependencies(extension: Hooks) { hooks = extension }
export const delayAi: Hook = async (options) => { await hooks?.delayAi(options) }
export const retireAi: Hook = async (options) => {
  if (hooks) return await hooks.retireAi(options)
  if (await options.tx.aiJob.count({ where: { fileId: options.fileId } })) {
    throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_AI_DISABLED', 'Enable AI maintenance to retire existing results before replacement.')
  }
}
