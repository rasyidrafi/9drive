import { spyOn } from 'bun:test'

type FetchCall = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>

export function spyOnFetch(implementation: FetchCall) {
  const target: { fetch: FetchCall } = globalThis
  return spyOn(target, 'fetch').mockImplementation(implementation)
}
