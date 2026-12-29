import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('stages a self-contained recovery source graph that starts without the app', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-stage-'))
  try {
    const stage = Bun.spawn(['bun', 'native/stage-worker-source.mjs', 'recovery', join(root, 'src')], { stdout: 'pipe', stderr: 'pipe' })
    const stageError = await new Response(stage.stderr).text()
    expect({ exit: await stage.exited, error: stageError }).toEqual({ exit: 0, error: '' })
    await symlink(resolve('node_modules'), join(root, 'node_modules'))
    const worker = Bun.spawn(['bun', join(root, 'src/recovery-remote-worker.ts')], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root }, stdout: 'pipe', stderr: 'pipe',
    })
    const error = await new Response(worker.stderr).text()
    expect(await worker.exited).not.toBe(0)
    expect(error).toContain('Missing remote recovery configuration')
    const scratch = join(root, 'scratch')
    await mkdir(scratch, { mode: 0o700 })
    let claimed = false
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      claimed = true
      return new Response(null, { status: 204 })
    } })
    const running = Bun.spawn(['bun', join(root, 'src/recovery-remote-worker.ts')], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, MEDIA_RECOVERY_REMOTE_URL: server.url.href,
        MEDIA_RECOVERY_REMOTE_TOKEN: 'test-token', MEDIA_RECOVERY_DIRECTORY: scratch, MEDIA_RECOVERY_PROFILES: 'png' },
      stdout: 'pipe', stderr: 'pipe',
    })
    try {
      for (let i = 0; i < 100 && !claimed && running.exitCode === null; i++) await Bun.sleep(50)
      if (!claimed) {
        running.kill()
        throw new Error(`Staged worker did not claim: ${await new Response(running.stderr).text()}`)
      }
    } finally { running.kill(); await running.exited; server.stop(true) }
    const source = await readFile(join(root, 'src/recovery-remote-worker.ts'), 'utf8')
    expect(source).toContain('checkRecoverySandbox')
  } finally { await rm(root, { recursive: true, force: true }) }
})
