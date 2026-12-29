import { copyFile, mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { builtinModules } from 'node:module'

// Computed imports and fork() targets are not discovered by the bundler.
const roots = new Map([
  ['compression', ['scripts/compression-worker.ts', 'modules/compressor/image-processor.ts']],
  ['thumbnail', ['scripts/media-worker.ts']],
  ['recovery-direct', ['recovery-direct-worker.ts']],
  ['processing', [
    'scripts/processing-worker.ts',
    'modules/ai/preview-remote-engine.ts',
    'modules/ai/people-remote-engine.ts',
    'modules/ai/still-preview-decoder.ts',
  ]],
])
const workerConfig = new Set([
  'config/media.ts',
  'config/worker-budget.ts',
  'config/worker-execution.ts',
  'config/worker-scratch.ts',
])
const recoveryConfig = new Set(['config/remote-recovery-client.ts', 'config/recovery.ts'])

const [, , target, destination] = process.argv
const entries = roots.get(target)
if (!entries || !destination) throw new Error('Usage: bun stage-worker-source.mjs <target> <destination>')

const source = await realpath('src')
const build = await Bun.build({
  entrypoints: entries.map(entry => resolve(source, entry)),
  target: 'bun',
  packages: 'external',
  metafile: true,
  absPaths: ['metafile'],
})
if (!build.success || !build.metafile) throw new Error(`Could not trace ${target} worker source`)

const { inputs } = build.metafile
const files = new Map()
for (const [path, input] of Object.entries(inputs)) {
  const file = await realpath(path)
  const name = relative(source, file)
  if (isAbsolute(name) || name === '..' || name.startsWith('../') || !name ||
      /^(?:app|server|main)\.[^/]+$/.test(name) ||
      (name.startsWith('config/') && !workerConfig.has(name) && !(target === 'recovery-direct' && recoveryConfig.has(name)))) {
    throw new Error(`${target} worker runtime graph includes forbidden source: ${path}`)
  }
  for (const dependency of input.imports) {
    if (target === 'recovery-direct' && dependency.external && !builtinModules.includes(dependency.path.replace(/^node:/, '')) && dependency.path !== 'zod') {
      throw new Error(`${target} worker runtime graph imports forbidden package ${dependency.path} from ${name}`)
    }
    if (dependency.external && /^(?:@prisma\/|prisma(?:\/|$)|\.prisma(?:\/|$))/.test(dependency.path)) {
      throw new Error(`${target} worker runtime graph imports ${dependency.path} from ${name}`)
    }
  }
  files.set(name, file)
}
for (const entry of entries) {
  if (!files.has(entry)) throw new Error(`Missing ${target} worker root: ${entry}`)
}

// Run the original source with Bun so relative import URLs and child IPC paths stay intact.
for (const [name, file] of files) {
  const output = resolve(destination, name)
  await mkdir(dirname(output), { recursive: true })
  await copyFile(file, output)
}
console.log(`Staged ${files.size} source files for ${target}`)
