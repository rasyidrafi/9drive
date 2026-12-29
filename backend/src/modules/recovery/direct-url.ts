export function recoveryDirectUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Invalid recovery transfer URL')
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new Error('Invalid recovery transfer URL')
  }
  return url
}

export function recoveryDirectHeaders(values: Record<string, string>): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(values)) {
    if (['authorization', 'cookie', 'proxy-authorization', 'x-recovery-lease'].includes(name.toLowerCase())) {
      throw new Error('Invalid recovery transfer headers')
    }
    try {
      headers.append(name, value)
    } catch {
      throw new Error('Invalid recovery transfer headers')
    }
  }
  return headers
}
