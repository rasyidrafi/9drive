export async function responseCode(response: Response): Promise<unknown> {
  const body = await response.json()
  return body && typeof body === 'object' && 'code' in body ? body.code : undefined
}
