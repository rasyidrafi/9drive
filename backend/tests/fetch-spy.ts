import { spyOn } from 'bun:test'

type FetchHandler = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>

export function spyOnFetch(handler: FetchHandler) {
  const { preconnect } = globalThis.fetch
  return spyOn(globalThis, 'fetch').mockImplementation(Object.assign(handler, { preconnect }))
}
