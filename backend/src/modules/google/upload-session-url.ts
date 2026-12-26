const ALLOWED_UPLOAD_HOSTS = ['www.googleapis.com', 'content.googleapis.com']
const UPLOAD_SESSION_PATH = '/upload/drive/v3/files'

function hasAllowedSessionTarget(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    ALLOWED_UPLOAD_HOSTS.includes(url.hostname) &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.hash === '' &&
    url.pathname === UPLOAD_SESSION_PATH
  )
}

function hasResumableSessionParams(url: URL): boolean {
  const uploadTypes = url.searchParams.getAll('uploadType')
  const uploadIds = url.searchParams.getAll('upload_id')
  return (
    uploadTypes.length === 1 &&
    uploadTypes[0] === 'resumable' &&
    uploadIds.length === 1 &&
    uploadIds[0].length > 0
  )
}

function isGoogleUploadSession(url: URL): boolean {
  return hasAllowedSessionTarget(url) && hasResumableSessionParams(url)
}

// WHY: A session URL is itself a credential and also receives bearer-authenticated requests.
export function googleUploadLocation(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return isGoogleUploadSession(url) ? url.href : null
  } catch {
    return null
  }
}
