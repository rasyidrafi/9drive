import { spyOn } from 'bun:test'
import type { dispatch } from '../../src/modules/workers/dispatch.js'

// Exercise real engines while retaining the producer's source and abort checks.
export async function installPeopleEngineDispatch() {
  const platform = await import('../../src/modules/workers/dispatch.js')
  const run: typeof dispatch = async options => {
    const verify = async () => {
      options.signal.throwIfAborted()
      if (options.check && !(await options.check())) throw new Error('Processing source changed')
    }
    await verify()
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
