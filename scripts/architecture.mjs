import { resolve, dirname, relative } from 'node:path'

function rule(message, create) {
  return { meta: { type: 'problem', schema: [], messages: { violation: message } }, create }
}

function report(context, node) {
  context.report({ node, messageId: 'violation' })
}

function property(node) {
  return node.computed ? node.property.value : node.property.name
}

function isEnvValue(node) {
  if (node?.type === 'ChainExpression') return isEnvValue(node.expression)
  return node?.type === 'MemberExpression' && node.object.type === 'MemberExpression'
    && node.object.object.name === 'process' && property(node.object) === 'env'
}

function checkBoolean(context) {
  function check(node) {
    if (isEnvValue(node)) report(context, node)
  }
  return {
    'IfStatement, WhileStatement, DoWhileStatement, ConditionalExpression': node => check(node.test),
    'UnaryExpression[operator="!"]': node => check(node.argument),
    'CallExpression[callee.name="Boolean"]': node => check(node.arguments[0]),
    'LogicalExpression[operator="&&"]': node => check(node.left),
  }
}

function checkFs(context) {
  const namespaces = new Set()
  return {
    ImportDeclaration(node) {
      if (!['node:fs', 'fs'].includes(node.source.value)) return
      for (const binding of node.specifiers) {
        if (binding.type !== 'ImportSpecifier') namespaces.add(binding.local.name)
        else if (binding.imported.name?.endsWith('Sync')) report(context, binding)
      }
    },
    ExportNamedDeclaration(node) {
      if (!['node:fs', 'fs'].includes(node.source?.value)) return
      for (const binding of node.specifiers) {
        if (binding.local.name?.endsWith('Sync')) report(context, binding)
      }
    },
    VariableDeclarator(node) {
      if (node.id.type !== 'ObjectPattern' || !namespaces.has(node.init?.name)) return
      for (const field of node.id.properties) {
        if (field.key?.name?.endsWith('Sync')) report(context, field)
      }
    },
    MemberExpression(node) {
      if (namespaces.has(node.object.name) && property(node)?.endsWith?.('Sync')) report(context, node)
    },
  }
}

function checkBootstrap(context) {
  const root = resolve(context.cwd, 'src')
  function check({ source }) {
    const specifier = source?.value
    if (typeof specifier !== 'string') return
    const target = specifier.startsWith('@/') ? resolve(root, specifier.slice(2))
      : resolve(dirname(context.filename), specifier)
    if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return
    const path = relative(root, target).replace(/\.[cm]?[tj]sx?$/, '')
    if (['main', 'server', 'app', 'App'].includes(path)) report(context, source)
  }
  return { 'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression': check }
}

function isDeferred(node) {
  if (node.type === 'PropertyDefinition') return !node.static
  if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return false
  return node.parent.type !== 'CallExpression' || node.parent.callee !== node
}

function checkStartup(context) {
  return {
    CallExpression(node) {
      const callee = node.callee
      if (callee.type !== 'Identifier' || !['fetch', 'setInterval', 'setTimeout'].includes(callee.name)) return
      const nested = context.sourceCode.getAncestors(node).some(isDeferred)
      if (!nested) report(context, node)
    },
  }
}

export const parameterLimits = { func: 2, constructor: 10 }

function positionalCount(node) {
  if (node?.type !== 'RestElement' || node.argument.type !== 'ArrayPattern') return 1
  return Math.max(1, node.argument.elements.reduce((count, element) => count + positionalCount(element), 0))
}

function checkRestParameters(context) {
  function check({ params, parent, type }) {
    const rest = params.at(-1)
    const expanded = positionalCount(rest)
    const isConstructor = (parent.type === 'MethodDefinition' && parent.kind === 'constructor')
      || type === 'TSConstructorType' || type === 'TSConstructSignatureDeclaration'
    const max = isConstructor ? parameterLimits.constructor : parameterLimits.func
    if (expanded > 1 && params.length - 1 + expanded > max) {
      context.report({ node: rest, messageId: 'violation', data: { max } })
    }
  }
  return {
    'FunctionDeclaration, FunctionExpression, ArrowFunctionExpression': check,
    'TSDeclareFunction, TSEmptyBodyFunctionExpression, TSFunctionType, TSConstructorType': check,
    'TSMethodSignature, TSCallSignatureDeclaration, TSConstructSignatureDeclaration': check,
  }
}

export const architecture = {
  rules: {
    'no-sync-fs': rule('Use node:fs/promises or a stream instead of synchronous file I/O.', checkFs),
    'explicit-env-boolean': rule('Parse flags explicitly: the string "false" is truthy.', checkBoolean),
    'no-bootstrap-import': rule('Do not import the application entry point into a feature.', checkBootstrap),
    'no-startup-work': rule('Start timers and network work explicitly, not during import.', checkStartup),
    'max-expanded-params': rule('Rest destructuring exceeds the {{max}}-parameter limit. Use a named options object.', checkRestParameters),
  },
}
