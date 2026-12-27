import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { mediaConfig } from '../../config/media.js'

export const processingTasks = ['image.rendition', 'video.rendition', 'video.frame', 'ai.preview', 'people.thumbnail', 'people.grouping'] as const
export type ProcessingTask = typeof processingTasks[number]
const PRIVATE_DIRECTORY = 0o700
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$/

export function availableProcessingTasks(ai: boolean): ProcessingTask[] {
  return processingTasks.filter(task => ai || !(task.startsWith('ai.') || task.startsWith('people.')))
}

export function processingRoot(): string | null {
  const root = mediaConfig.renditionRoot
  return root !== undefined && path.isAbsolute(root) ? path.join(root, 'processing-v2') : null
}

export function processingDir(id: string): string {
  const root = processingRoot()
  if (root === null || !UUID.test(id)) throw new Error('Invalid processing workspace')
  return path.join(root, id)
}

export async function discardWorkspace(id: string) {
  await rm(processingDir(id), { recursive: true, force: true })
}

async function stageFile(source: string, target: string) {
  try {
    await link(source, target)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV')) throw error
    await copyFile(source, target, constants.COPYFILE_EXCL)
  }
}

async function prepareWorkspace(id: string) {
  const dir = processingDir(id)
  await mkdir(path.dirname(dir), { recursive: true, mode: PRIVATE_DIRECTORY })
  await mkdir(dir, { mode: PRIVATE_DIRECTORY })
  await mkdir(path.join(dir, 'output'), { mode: PRIVATE_DIRECTORY })
  return dir
}

export async function stageInput(id: string, input: string | { size: number }) {
  const dir = await prepareWorkspace(id)
  if (typeof input !== 'string') return BigInt(input.size)
  const source = await lstat(input)
  if (!source.isFile() || source.size <= 0) throw new Error('Invalid processing input')
  await stageFile(input, path.join(dir, 'input'))
  return BigInt(source.size)
}

export async function collectOutput(id: string, outputDir: string) {
  const dir = path.join(processingDir(id), 'output')
  const entries = await readdir(dir, { withFileTypes: true })
  if (!entries.every(entry => entry.isFile() && SAFE_NAME.test(entry.name))) throw new Error('Invalid worker artifacts')
  await mkdir(outputDir, { recursive: true, mode: PRIVATE_DIRECTORY })
  for (const entry of entries) await stageFile(path.join(dir, entry.name), path.join(outputDir, entry.name))
}
