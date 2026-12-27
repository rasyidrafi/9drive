import { GroupingDispatchError } from '../people-remote.js'

export async function gatherAvailable<T, R>(targets: T[], gather: (target: T, proposalUnavailable: boolean) => Promise<R>) {
  const ready: R[] = []
  const deferred: T[] = []
  for (const target of targets) {
    try {
      ready.push(await gather(target, deferred.length > 0))
    } catch (error) {
      if (!(error instanceof GroupingDispatchError)) throw error
      deferred.push(target)
    }
  }
  return { ready, deferred }
}
