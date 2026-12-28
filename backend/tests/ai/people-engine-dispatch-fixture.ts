import { spyOn } from 'bun:test'
import type { dispatch } from '../../src/modules/workers/dispatch.js'

// Exercise real engines while retaining the producer's source and abort checks.
export async function installPeopleEngineDispatch(onTask?: (task: string) => void) {
  const platform = await import('../../src/modules/workers/dispatch.js')
  const run: typeof dispatch = async options => {
    onTask?.(options.task)
    const verify = async () => {
      options.signal.throwIfAborted()
      if (options.check && !(await options.check())) throw new Error('Processing source changed')
    }
    await verify()
    if (options.sourceRef) {
      const { prisma } = await import('../../src/config/prisma.js')
      const { stageSource } = await import('../../src/modules/renditions/source.js')
      const { sourceVersion } = await import('../../src/modules/media/version.js')
      const file = await prisma.file.findFirst({
        where: { id: options.sourceRef.id, userId: options.userId, status: 'active', deletedAt: null },
        include: { connectedAccount: true },
      })
      if (!file?.connectedAccount || file.provider !== 's3' ||
          file.sizeBytes !== BigInt(options.sourceRef.size) || sourceVersion(file) !== options.sourceRef.version) {
        throw new Error('Processing source unavailable')
      }
      await stageSource({ ...file, connectedAccount: file.connectedAccount }, {
        destination: options.input, signal: options.signal,
      })
    }
    const engine = options.task === 'ai.preview'
      ? await import('../../src/modules/ai/preview-remote-engine.js')
      : options.task === 'people.thumbnail'
        ? await import('../../src/modules/ai/people-remote-engine.js')
        : undefined
    if (!engine) throw new Error('Unexpected processing task')
    const result = await engine.execute(options)
    await verify()
    return result
  }
  return spyOn(platform, 'dispatch').mockImplementation(run)
}
