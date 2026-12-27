import { realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const root = realpathSync(resolve(import.meta.dirname, '..'))
const cwd = realpathSync(process.cwd())
if (![join(root, 'backend'), join(root, 'frontend')].includes(cwd)) {
  throw new Error('Run lint-fix from the backend or frontend service.')
}
const files = process.argv.slice(2).map(file => resolve(file))
if (!files.length) throw new Error('Specify source files: bun ../scripts/lint-fix.mjs src/example.ts')
if (!files.every(file => {
  const path = relative(cwd, file).split(sep)
  return path[0] === 'src' && !path.includes('node_modules') && /\.tsx?$/.test(file) &&
    realpathSync(file) === file && statSync(file).isFile()
})) {
  throw new Error('Only TypeScript service source files can be fixed.')
}

const biome = join(cwd, 'node_modules/@biomejs/biome/bin/biome')
for (const args of [
  [biome, 'format', '--write'],
  [biome, 'lint'],
  ['lint', '--no-script', '--type-aware', '--tsconfig', 'tsconfig.ai.json', '--no-inline-config', '-c', 'lint.config.mjs'],
]) {
  const result = Bun.spawnSync([process.execPath, ...args, '--', ...files], {
    cwd, stdout: 'inherit', stderr: 'inherit',
  })
  if (!result.success) process.exitCode = 1
}
