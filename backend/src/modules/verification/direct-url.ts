export function transferUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Invalid storage transfer URL')
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new Error('Invalid storage transfer URL')
  }
  return url
}

export function transferHeaders(values: Record<string, string>): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(values)) {
    if (['authorization', 'cookie', 'proxy-authorization', 'x-transfer-lease'].includes(name.toLowerCase())) {
      throw new Error('Invalid storage transfer headers')
    }
    try {
      headers.append(name, value)
    } catch {
      throw new Error('Invalid storage transfer headers')
    }
  }
  return headers
}
