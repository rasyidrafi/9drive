import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Invalidate file-local results when this inline plugin changes.
const version = createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex')

// Failed Node equality assertions recursively inspect React fibers attached to DOM nodes.
const lookups = new Set(['querySelector', 'querySelectorAll', 'getElementById', 'closest', 'createElement'])
const references = new Set(['activeElement', 'parentElement', 'firstChild', 'lastChild', 'nextElementSibling', 'previousElementSibling'])
const comparisons = /^(?:not)?(?:deep)?(?:strict)?equal$/i

function initializer(source, identifier) {
  for (let scope = source.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name)
    if (variable) return variable.defs[0]?.node.init
  }
}

function isDom(node) {
  if (node?.type === 'MemberExpression') return references.has(node.property.name)
  if (node?.type === 'ChainExpression') return isDom(node.expression)
  return node?.type === 'CallExpression' && lookups.has(node.callee.property?.name)
}

function domOperand(source, node) {
  if (node.type === 'Identifier') return isDom(initializer(source, node))
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
    return isDom(initializer(source, node.callee)?.body)
  }
  return isDom(node)
}

const rule = {
  meta: { type: 'problem', schema: [], messages: {
    unsafe: 'Compare DOM identity with assert.ok(actual === expected) instead of printing a React DOM tree on failure.',
  } },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node
        if (callee.object?.name !== 'assert' || !comparisons.test(callee.property.name)) return
        if (node.arguments.slice(0, 2).some(arg => domOperand(context.sourceCode, arg))) {
          context.report({ node, messageId: 'unsafe' })
        }
      },
    }
  },
}

export default [{
  files: ['tests/**/*.mjs'],
  linterOptions: { noInlineConfig: true },
  plugins: { safety: { meta: { name: 'safety', version }, rules: { 'no-dom-diff': rule } } },
  rules: { 'safety/no-dom-diff': 'error' },
}]
