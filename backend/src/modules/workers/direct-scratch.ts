import { lstat, readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const privateModeMask = 0o077
const scratchMaxAgeMs = 86_400_000

export async function validateRoot(root: string) {
  const info = await lstat(root)
  if (!isAbsolute(root) || !info.isDirectory() || (info.mode & privateModeMask) !== 0 || info.uid !== process.getuid?.()) throw new Error('Invalid worker scratch directory')
}

export async function cleanupDirectScratch(root: string) {
  await validateRoot(root)
  for (const name of await readdir(root)) {
    if (!/^\.direct-[a-zA-Z0-9]{6}$/.test(name)) continue
    const path = join(root, name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & privateModeMask) === 0 && Date.now() - info.mtimeMs > scratchMaxAgeMs) await rm(path, { recursive: true, force: true })
  }
}
