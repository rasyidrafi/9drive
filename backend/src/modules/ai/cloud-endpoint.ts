import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Agent } from 'undici'
import { dnsLookupCallback } from './dns-lookup.js'

/* WHY: Cloud models are reached only over public HTTPS endpoints. Custom endpoints
 * are validated before use and resolved inside the socket lookup so DNS rebinding
 * cannot bypass the address policy; provider responses never reach error messages. */

export class CloudClassificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CloudClassificationError'
  }
}

export function fail(message: string): never {
  throw new CloudClassificationError(message)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const IPV4_VERSION = 4
const IPV6_VERSION = 6
const BYTE_BITS = 8
const BYTE_MASK = 0xff
const HEX_RADIX = 16
const IPV6_GROUPS = 8
const IPV6_GLOBAL_UNICAST_MIN = 0x2000
const IPV6_GLOBAL_UNICAST_MAX = 0x3fff
const IPV6_SPECIAL_PREFIX = 0x2001
const IPV6_DOCUMENTATION_SUBNET = 0x0db8
const IPV6_TEREDO_SUBNET = 0x0000
const IPV6_ORCHID_MASK = 0xfff0
const IPV6_ORCHID_SUBNET = 0x0010
const IPV6_6TO4_PREFIX = 0x2002
const IPV4_BITS = 32
const IPV4_FULL_MASK = 0xffffffff
const IPV4_BASE = 256
const IPV4_OCTETS = 4
const IPV4_MULTICAST_MIN = 224
const HEX_GROUP = /^[0-9a-f]{1,4}$/
export const MAX_CUSTOM_BASE_URL_CHARS = 2048
const INVALID_CUSTOM_BASE_URL = 'Invalid custom base URL.'
const URL_CONTROL_CHARS = /[\u0000-\u0020\u007f]/

/* WHY: Block special-use, private, carrier-grade NAT, loopback, link-local, cloud
 * metadata, Azure platform, relay, documentation, benchmarking and reserved IPv4
 * ranges before a custom endpoint can be contacted. */
const BLOCKED_IPV4_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16/32',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
]

const INTERNAL_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.home.arpa',
  '.lan',
  '.intranet',
  '.corp',
  '.localdomain',
]

type Ipv4Range = { network: number; mask: number }

function parseIpv4Cidr(cidr: string): Ipv4Range {
  const [address, prefixText] = cidr.split('/')
  const prefix = Number(prefixText)
  const addressValue = address
    .split('.')
    .map(Number)
    .reduce((total, octet) => total * IPV4_BASE + octet, 0)
  const mask = prefix === 0 ? 0 : (IPV4_FULL_MASK << (IPV4_BITS - prefix)) >>> 0
  return { network: addressValue & mask, mask }
}

const BLOCKED_IPV4_RANGES = BLOCKED_IPV4_CIDRS.map(parseIpv4Cidr)

function isBlockedIpv4(address: string): boolean {
  const octets = address.split('.').map(Number)
  if (octets.length !== IPV4_OCTETS || !octets.every(Number.isInteger)) return true
  const [first] = octets
  if (first >= IPV4_MULTICAST_MIN) return true
  const value = octets.reduce((total, octet) => total * IPV4_BASE + octet, 0)
  return BLOCKED_IPV4_RANGES.some((range) => (value & range.mask) === range.network)
}

function expandEmbeddedIpv4(text: string): string | null {
  const embedded = text.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1]
  if (embedded === undefined) return text
  if (isIP(embedded) !== IPV4_VERSION) return null
  const [first, second, third, fourth] = embedded.split('.').map(Number)
  const high = ((first << BYTE_BITS) | second).toString(HEX_RADIX)
  const low = ((third << BYTE_BITS) | fourth).toString(HEX_RADIX)
  return `${text.slice(0, -embedded.length)}${high}:${low}`
}

function expandCompressedIpv6(leftText: string, rightText: string): string[] | null {
  const left = leftText === '' ? [] : leftText.split(':')
  const right = rightText === '' ? [] : rightText.split(':')
  const missing = IPV6_GROUPS - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array.from({ length: missing }, () => '0'), ...right]
}

function fullIpv6Groups(text: string): string[] | null {
  const groups = text.split(':')
  return groups.length === IPV6_GROUPS ? groups : null
}

function parseIpv6(value: string): number[] | null {
  const lowered = value.toLowerCase()
  if (lowered.includes('%')) return null
  const expanded = expandEmbeddedIpv4(lowered)
  if (expanded === null) return null
  const halves = expanded.split('::')
  if (halves.length > 2) return null
  const groups =
    halves.length === 2 ? expandCompressedIpv6(halves[0], halves[1]) : fullIpv6Groups(expanded)
  if (groups === null || groups.some((group) => !HEX_GROUP.test(group))) return null
  return groups.map((group) => Number.parseInt(group, HEX_RADIX))
}

function isReservedIpv6Prefix(first: number, second: number): boolean {
  if (first !== IPV6_SPECIAL_PREFIX) return false
  return (
    second === IPV6_DOCUMENTATION_SUBNET ||
    second === IPV6_TEREDO_SUBNET ||
    (second & IPV6_ORCHID_MASK) === IPV6_ORCHID_SUBNET
  )
}

function embeddedIpv4(groups: number[]): string {
  const [, second, third] = groups
  return `${second >> BYTE_BITS}.${second & BYTE_MASK}.${third >> BYTE_BITS}.${third & BYTE_MASK}`
}

function isBlockedIpv6(groups: number[]): boolean {
  const [first, second] = groups
  /* WHY: Only global unicast (2000::/3) is eligible; loopback, mapped, ULA,
   * link-local, multicast and reserved ranges are all outside it. */
  if (first < IPV6_GLOBAL_UNICAST_MIN || first > IPV6_GLOBAL_UNICAST_MAX) return true
  if (isReservedIpv6Prefix(first, second)) return true
  if (first === IPV6_6TO4_PREFIX) {
    /* WHY: 6to4 embeds an IPv4 address in groups 1 and 2. */
    return isBlockedIpv4(embeddedIpv4(groups))
  }
  return false
}

function isBlockedIp(address: string): boolean {
  const version = isIP(address)
  if (version === IPV4_VERSION) return isBlockedIpv4(address)
  if (version !== IPV6_VERSION) return true
  const groups = parseIpv6(address)
  if (groups === null) return true
  return isBlockedIpv6(groups)
}

function isBlockedHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host === '') return true
  const version = isIP(host)
  if (version !== 0) return isBlockedIp(host)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  return INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function parseCustomBaseUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  if (value.length < 1 || value.length > MAX_CUSTOM_BASE_URL_CHARS) return null
  if (URL_CONTROL_CHARS.test(value)) return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function isHttpsEndpointUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname !== '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  )
}

export function validateCustomBaseUrl(value: unknown): URL {
  const parsed = parseCustomBaseUrl(value)
  if (parsed === null || !isHttpsEndpointUrl(parsed) || isBlockedHostname(parsed.hostname)) {
    fail(INVALID_CUSTOM_BASE_URL)
  }
  return parsed
}

export function customSystemOneUrl(baseUrl: string): string {
  const parsed = validateCustomBaseUrl(baseUrl)
  let path = parsed.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/v1/systemone')) {
    path = path.endsWith('/v1') ? `${path}/systemone` : `${path}/v1/systemone`
  }
  return parsed.origin + path
}

type ResolvedAddress = { address: string; family: number }
function wantsAllAddresses(options: unknown): boolean {
  if (typeof options !== 'object' || options === null || !('all' in options)) return false
  return options.all === true
}

function resolutionIsSafe(records: ResolvedAddress[]): boolean {
  return records.length > 0 && records.every((record) => !isBlockedIp(record.address))
}

/* WHY: Resolve and validate DNS inside the socket's lookup callback and return the
 * vetted address directly so a second lookup (rebinding) cannot occur. Node
 * passes `all: true` for TLS connections; return the vetted list in that case. */
const safeDnsLookup = dnsLookupCallback(([host, options, callback]) => {
  const wantsAll = wantsAllAddresses(options)
  void dnsLookup(host, { all: true, verbatim: true }).then(
    (records) => {
      if (!resolutionIsSafe(records)) {
        callback(new Error('Blocked host resolution.'), '', 0)
        return
      }
      if (wantsAll) {
        callback(
          null,
          records.map((record) => ({ address: record.address, family: record.family })),
        )
        return
      }
      const [chosen] = records
      callback(null, chosen.address, chosen.family)
    },
    () => {
      callback(new Error('Host resolution failed.'), '', 0)
    },
  )
})

export const safeDispatcher = new Agent({
  connections: 8,
  connect: {
    timeout: 5000,
    autoSelectFamily: false,
    lookup: safeDnsLookup,
  },
})
