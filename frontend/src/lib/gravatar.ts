const HEX_RADIX = 16
const BYTE_HEX_WIDTH = 2
const SEED_RADIX = 36
const SEED_MULTIPLIER = 31

// WHY: Keep legacy avatar seeds stable without Web Crypto. This fallback is never a Gravatar identifier.
function fallbackSeed(seed: string) {
  let hash = 0
  for (let index = 0; index < seed.length; index++) {
    hash = (Math.imul(hash, SEED_MULTIPLIER) + seed.charCodeAt(index)) | 0
  }
  return Math.abs(hash).toString(SEED_RADIX)
}

async function avatarDigest(seed: string) {
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed))
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(HEX_RADIX).padStart(BYTE_HEX_WIDTH, '0'),
    ).join('')
  } catch {
    return null
  }
}

async function hasAvatar(url: string) {
  try {
    const response = await fetch(url, { method: 'HEAD' })
    return response.ok
  } catch {
    return false
  }
}

export async function getGravatarUrl(email: string | undefined, size: number) {
  const normalized = email?.trim().toLowerCase()
  const seed = normalized ?? 'default-user'
  const digest = await avatarDigest(seed)
  if (normalized !== undefined && normalized !== '' && digest !== null) {
    const url = `https://www.gravatar.com/avatar/${digest}?s=${size}&d=404`
    if (await hasAvatar(url)) return url
  }
  const hash = digest ?? fallbackSeed(seed)
  return `https://api.dicebear.com/8.x/bottts/svg?seed=${encodeURIComponent(hash)}&size=${size}&backgroundColor=b6e3f4,c0aede,d1f4cc,ffdfbf,ffd5dc`
}
