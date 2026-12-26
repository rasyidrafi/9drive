import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { relative, resolve } from 'node:path'
import { prepareLintCli } from './eslint.mjs'

const files = process.argv.slice(2).map(file => relative(process.cwd(), resolve(file)).replaceAll('\\', '/'))
if (!files.length) throw new Error('Specify source files: npm run lint:fix -- src/example.ts')
if (!files.every(file => /^src\/.+\.tsx?$/.test(file) && !file.includes('/node_modules/'))) {
  throw new Error('Only TypeScript service source files can be fixed.')
}
prepareLintCli(process.cwd())
const load = createRequire(resolve('package.json'))
const { ESLint } = load('eslint')
const safeFixes = new Set([
  'import-x/newline-after-import',
  '@typescript-eslint/return-await',
  '@typescript-eslint/no-unnecessary-type-assertion',
])
const eslint = new ESLint({ fix: message => safeFixes.has(message.ruleId) })
try {
  execFileSync(process.execPath, [resolve('node_modules/@biomejs/biome/bin/biome'), 'check', '--write', '--assist-enabled=false', '--', ...files], { stdio: 'inherit' })
} catch {
  process.exitCode = 1
}
const results = await eslint.lintFiles(files)
await ESLint.outputFixes(results)
console.log((await eslint.loadFormatter('stylish')).format(results))
if (results.some(file => file.errorCount)) process.exitCode = 1
