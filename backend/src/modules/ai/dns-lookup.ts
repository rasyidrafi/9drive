import type { LookupFunction } from 'node:net'
import { threeArgumentCallback } from '../../utils/positional-callback.js'

export function dnsLookupCallback(handle: (args: Parameters<LookupFunction>) => void): LookupFunction {
  return threeArgumentCallback(handle)
}
