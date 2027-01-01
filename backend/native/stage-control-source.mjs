import { copyFile, mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

const [, , target, destination] = process.argv
if (!['ai', 'core'].includes(target) || !destination) throw new Error('Usage: bun native/stage-control-source.mjs <ai|core> <destination|--check>')
const checkOnly = destination === '--check'

// Include computed imports and the metadata-only commands used by operators.
const entries = [
  'server.ts', 'transfer-direct-coordinator.ts', 'modules/renditions/worker.ts',
  'modules/workers/dispatch.ts', 'scripts/retry-compression-upgrade.ts',
  'scripts/set-user-role.ts', 'scripts/seed-google-config-if-present.ts', 'scripts/seed-google-config.ts',
  'scripts/revoke-public-drive-permissions.ts', 'scripts/test-s3-connection.ts',
]
if (target === 'ai') entries.push('modules/ai/vector/indexer.ts', 'modules/ai/index.ts', 'modules/ai/routing.ts', 'modules/ai/enrollment.ts', 'modules/ai/profiles.ts')
const source = await realpath('src')
const build = await Bun.build({
  entrypoints: entries.map(entry => resolve(source, entry)),
  target: 'bun',
  packages: 'external',
  metafile: true,
  absPaths: ['metafile'],
})
if (!build.success || !build.metafile) throw new Error('Cannot trace control services')
const files = new Map()
// WHY: Only these exact media-frames files are pure synchronous descriptor/allocator modules with no I/O or decoder imports.
const forbidden = /^(?:transfer-direct-worker\.ts|scripts\/.*-worker\.ts|modules\/(?:compressor|processing-worker|media-worker|media-renderer)\/|modules\/media-frames\/(?!(?:limits|dimensions|abortable|face-events|face-reservoir)\.ts$)|modules\/archive\/worker|modules\/renditions\/remote-engine)/
const blocked = []
for (const [path, input] of Object.entries(build.metafile.inputs)) {
  const file = await realpath(path)
  const name = relative(source, file)
  if (!name || isAbsolute(name) || name === '..' || name.startsWith('../')) throw new Error('Control source outside backend')
  if (forbidden.test(name) || (target === 'core' && name.startsWith('modules/ai/'))) blocked.push(name)
  for (const dependency of input.imports) {
    if (dependency.external && (/^(?:sharp|exifr)$/.test(dependency.path) ||
        (name !== 'modules/system/update.routes.ts' && /^(?:node:)?child_process$/.test(dependency.path)))) blocked.push(name + ' imports ' + dependency.path)
  }
  files.set(name, file)
}
if (blocked.length) throw new Error('Control graph contains worker code: ' + blocked.join(', '))
for (const name of entries) if (!files.has(name)) throw new Error('Missing control service ' + name)
if (checkOnly) console.log('Checked ' + files.size + ' control source files for ' + target)
else {
  for (const [name, file] of files) {
    const output = resolve(destination, name)
    await mkdir(dirname(output), { recursive: true })
    await copyFile(file, output)
  }
  console.log('Staged ' + files.size + ' control source files for ' + target)
}
