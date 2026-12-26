import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Response } from 'express'
import { Router } from 'express'
import { HTTP } from '../../utils/http-status.js'
import { isMissingFile } from './files.js'

const run = promisify(execFile)
const initiating = 'Initiating update...'
export const updateRouter = Router()

async function canUpdate() {
  try {
    await run('git', ['--version'], { timeout: 3000 })
    return true
  } catch {
    return false
  }
}

async function inspectUpdateScript(updateScript: string) {
  try {
    return (await stat(updateScript)).isFile() ? 'available' : 'unusable'
  } catch (error) {
    return isMissingFile(error) ? 'missing' : 'unusable'
  }
}

async function pullUpdate(projectRoot: string, res: Response) {
  try {
    await run('git', ['pull'], { cwd: projectRoot, timeout: 60_000 })
    // WHY: Preserve the fallback response shape without exposing remote output or credentials.
    return res.json({
      status: 'success',
      message: 'System code updated successfully. Dev servers will auto-restart.',
      stdout: '',
      stderr: '',
    })
  } catch {
    return res.status(HTTP.INTERNAL_SERVER_ERROR).json({
      code: 'UPDATE_FAILED',
      message: 'Failed to run git pull. Make sure git is installed and configured.',
    })
  }
}

function updateStartFailed(res: Response) {
  return res
    .status(HTTP.INTERNAL_SERVER_ERROR)
    .json({ code: 'UPDATE_FAILED', message: 'Failed to start update script.' })
}

async function launchUpdateScript(projectRoot: string, res: Response) {
  try {
    // WHY: Reset stale progress before the frontend starts polling.
    await writeFile(path.join(projectRoot, 'update.log'), `${initiating}\n`)
    const child = spawn('bash', ['update.sh'], {
      cwd: projectRoot,
      detached: true,
      stdio: 'ignore',
    })
    await once(child, 'spawn')
    child.unref()
    return res.json({
      status: 'success',
      message:
        'System update initiated. Rebuilding and restarting backend & frontend in the background. Please wait ~1 minute and refresh the page.',
    })
  } catch {
    return updateStartFailed(res)
  }
}

updateRouter.post('/update', async (_req, res) => {
  if (!(await canUpdate())) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'GIT_NOT_FOUND',
      message: 'Git is unavailable. Update this installation from the deployment host.',
    })
  }

  const projectRoot = path.resolve(process.cwd(), '..')
  const script = await inspectUpdateScript(path.join(projectRoot, 'update.sh'))
  if (script === 'missing') return await pullUpdate(projectRoot, res)
  if (script === 'unusable') return updateStartFailed(res)
  return await launchUpdateScript(projectRoot, res)
})

function publicUpdateLog(log: string) {
  // WHY: Script diagnostics can include secrets, so only relay status markers used by the UI.
  const outcome = Array.from(log.matchAll(/^=== System Update (Completed|Failed|Aborted)\b/gim))
    .at(-1)?.[1]
    ?.toLowerCase()
  if (outcome === 'completed') return '=== System Update Completed ==='
  if (outcome === 'failed' || outcome === 'aborted') {
    return '=== System Update Failed ===\nCheck the deployment host for details.'
  }
  if (/^Initiating update\.\.\./m.test(log)) return initiating
  return log.trim() ? 'Update history is available on the deployment host.' : ''
}

updateRouter.get('/update-log', async (_req, res) => {
  res.set('Cache-Control', 'no-store')
  const available = await canUpdate()
  try {
    const log = await readFile(path.resolve(process.cwd(), '..', 'update.log'), 'utf8')
    return res.json({ canUpdate: available, log: publicUpdateLog(log) })
  } catch (error) {
    if (isMissingFile(error)) {
      return res.json({ canUpdate: available, log: 'No update history found.' })
    }
    return res
      .status(HTTP.INTERNAL_SERVER_ERROR)
      .json({ code: 'READ_LOG_FAILED', message: 'Failed to read update log file.' })
  }
})
