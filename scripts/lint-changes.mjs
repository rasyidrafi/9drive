import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'

const root = join(import.meta.dirname, '..')
const [mode, base] = process.argv.slice(2)
const staged = mode === '--staged'
if (!staged && (mode !== '--base' || !/^[a-f0-9]{40}$/.test(base ?? ''))) {
  throw new Error('Pass --staged or --base <full commit SHA>')
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
const diff = ['diff', '--no-ext-diff', '--no-textconv', ...(staged ? ['--cached'] : [base, 'HEAD'])]
const paths = git(...diff, '--name-only', '-z', '--diff-filter=ACMR').split('\0')

function addedLines(file) {
  const patch = git(...diff, '--unified=0', '--', file)
  const ranges = []
  for (const match of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1])
    ranges.push([start, start + Number(match[2] ?? 1)])
  }
  return ranges
}

const services = ['backend', 'frontend'].map(service => ({
  service,
  files: paths.filter(file => file.startsWith(`${service}/src/`) && /\.tsx?$/.test(file)),
})).filter(({ files }) => files.length)

for (const { service, files } of services) {
  const cwd = join(root, service)
  if (staged && git('diff', '--name-only', '--', ...files)) {
    throw new Error('Partially staged source detected. Stage or stash the remaining changes before linting.')
  }
  if (staged) {
    const biome = join(cwd, 'node_modules/@biomejs/biome/bin/biome')
    const sources = files.filter(file => service === 'frontend' || file.endsWith('.ts'))
    if (sources.length) {
      const result = spawnSync(process.execPath, [biome, 'lint', ...sources], { cwd: root, stdio: 'inherit' })
      if (result.error) throw result.error
      if (result.status !== 0) process.exit(result.status ?? 1)
    }
  }
}

// This API invocation is a one-shot CLI, not an editor watch session.
process.env.TSESTREE_SINGLE_RUN = 'true'
for (const { service, files } of services) {
  const cwd = join(root, service)
  const load = createRequire(join(cwd, 'package.json'))
  const { ESLint } = load('eslint')
  const eslint = new ESLint({ cwd, globInputPaths: false })
  const results = await eslint.lintFiles(files.map(file => join(root, file)))
  for (const result of results) {
    if (!result.messages.length) continue
    const path = relative(root, result.filePath)
    const ranges = addedLines(path)
    for (const message of result.messages) {
      if (!message.fatal && message.line && !ranges.some(([start, end]) => start <= message.line && message.line < end)) continue
      console.error(`${path}:${message.line ?? 1}:${message.column ?? 1} ${message.ruleId ?? 'lint'} ${message.message}`)
      if (message.severity === 2) process.exitCode = 1
    }
  }
}
