const functions = new Set(['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression'])
const effects = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect'])
const observers = new Set(['IntersectionObserver', 'MutationObserver', 'ResizeObserver', 'PerformanceObserver'])

function rule(message, create) {
  return {
    meta: { type: 'problem', schema: [], messages: { violation: message } },
    create(context) {
      return create(context.sourceCode, (node, data) => context.report({ node, messageId: 'violation', data }))
    },
  }
}

function member(node) {
  if (node?.type !== 'MemberExpression') return undefined
  return node.computed ? node.property.value : node.property.name
}

function globalCall(node) {
  if (node?.type === 'Identifier') return node.name
  if (['window', 'globalThis', 'self'].includes(node?.object?.name)) return member(node)
}

function unwrap(node) {
  while (['ChainExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(node?.type)) {
    node = node.expression
  }
  return node
}

// Walk code executed by the callback, not nested event handlers, timer callbacks, etc.
function walk(node, visit) {
  if (!node?.type || functions.has(node.type)) return
  visit(node)
  for (const [key, child] of Object.entries(node)) {
    if (key === 'parent') continue
    if (Array.isArray(child)) child.forEach(item => walk(item, visit))
    else walk(child, visit)
  }
}

function localFunction(node) {
  node = unwrap(node)
  if (functions.has(node?.type)) return node
  if (node?.type !== 'Identifier') return undefined
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scope.params?.some(param => param.name === node.name)) return undefined
    if (!['BlockStatement', 'Program'].includes(scope.type)) continue
    for (const statement of scope.body) {
      const declaration = statement.declaration ?? statement
      if (declaration.type === 'FunctionDeclaration' && declaration.id?.name === node.name) return declaration
      const binding = declaration.declarations?.find(item => item.id.name === node.name)
      if (binding) return declaration.kind === 'const' && functions.has(binding.init?.type) ? binding.init : undefined
    }
  }
}

function effectCallbacks(check) {
  const imports = new Set()
  const namespaces = new Set()
  const calls = []
  return {
    ImportDeclaration(node) {
      if (node.source.value !== 'react' || node.importKind === 'type') return
      for (const specifier of node.specifiers) {
        if (specifier.importKind === 'type') continue
        if (specifier.type !== 'ImportSpecifier') namespaces.add(specifier.local.name)
        else if (effects.has(specifier.imported.name ?? specifier.imported.value)) imports.add(specifier.local.name)
      }
    },
    CallExpression(node) { calls.push(node) },
    'Program:exit'() {
      for (const { callee, arguments: args } of calls) {
        const isEffect = imports.has(callee.name) || (effects.has(member(callee)) && namespaces.has(callee.object.name))
        if (!isEffect) continue
        const callback = localFunction(args[0])
        if (callback) check(callback)
      }
    },
  }
}

function assignedResource(node) {
  let expression = node
  while (['ConditionalExpression', 'LogicalExpression', 'ChainExpression', 'TSAsExpression'].includes(expression.parent?.type)) {
    expression = expression.parent
  }
  const parent = expression.parent
  if (parent?.type === 'VariableDeclarator' && parent.init === expression) return parent.id
  if (parent?.type === 'AssignmentExpression' && parent.right === expression) return parent.left
}

function option(node, name) {
  if (node?.type !== 'ObjectExpression') return undefined
  return node.properties.find(prop => prop.type === 'Property' && (prop.key.name ?? prop.key.value) === name)?.value
}

function capture(node, text) {
  if (!node) return 'false'
  if (node.type === 'ObjectExpression') {
    if (node.properties.some(prop => prop.type === 'SpreadElement' || prop.computed)) return undefined
    return option(node, 'capture') ? text(option(node, 'capture')) : 'false'
  }
  return text(node)
}

function effectCleanup(source, report) {
  const text = node => {
    node = unwrap(node)
    return node?.type === 'Literal' && typeof node.value === 'string' ? JSON.stringify(node.value) : node && source.getText(node)
  }
  function matchesListener({ callee, arguments: args }, remove) {
    const [event, handler, options] = args
    const [removedEvent, removedHandler, removedOptions] = remove.arguments
    const addedCapture = capture(options, text)
    return member(remove.callee) === 'removeEventListener'
      && text(callee.object) === text(remove.callee.object)
      && text(event) === text(removedEvent)
      && !functions.has(unwrap(handler)?.type) && !functions.has(unwrap(removedHandler)?.type)
      && !['CallExpression', 'NewExpression', 'ObjectExpression'].includes(unwrap(handler)?.type)
      && text(handler) === text(removedHandler)
      && addedCapture !== undefined && addedCapture === capture(removedOptions, text)
  }
  function checkListener(node, calls) {
    const [event, handler, options] = node.arguments
    if (!event || !handler || option(options, 'once')?.value === true) return
    const signal = option(options, 'signal')
    if (member(signal) === 'signal' && calls.some(call => member(call.callee) === 'abort'
      && text(call.callee.object) === text(signal.object))) return
    if (!calls.some(call => matchesListener(node, call))) {
      report(node, { resource: 'event listener', teardown: 'remove the same listener (target, event, callback and capture), or abort its signal' })
    }
  }
  const releases = new Map([
    ['setInterval', 'clearInterval'], ['setTimeout', 'clearTimeout'], ['requestAnimationFrame', 'cancelAnimationFrame'],
  ])
  function checkResource(node, calls) {
    const { callee } = node
    if (node.type === 'CallExpression' && member(callee) === 'addEventListener') return checkListener(node, calls)
    const handle = text(assignedResource(node))
    const release = releases.get(globalCall(callee))
    if (node.type === 'CallExpression' && release && !calls.some(call => handle
      && globalCall(call.callee) === release && text(call.arguments[0]) === handle)) {
      report(node, { resource: globalCall(callee), teardown: `call ${release} with the acquired handle` })
    }
    if (node.type === 'NewExpression' && observers.has(globalCall(callee)) && !calls.some(call => handle
      && ['disconnect', 'unobserve'].includes(member(call.callee)) && text(call.callee.object) === handle)) {
      report(node, { resource: globalCall(callee), teardown: 'disconnect the acquired observer' })
    }
    if (node.type === 'CallExpression' && member(callee) === 'createObjectURL' && callee.object.name === 'URL'
      && !calls.some(call => handle && member(call.callee) === 'revokeObjectURL' && call.callee.object.name === 'URL'
        && text(call.arguments[0]) === handle)) {
      report(node, { resource: 'object URL', teardown: 'revoke the acquired URL' })
    }
  }
  return effectCallbacks(callback => {
    const setup = []
    const returns = []
    walk(callback.body, node => {
      if (['CallExpression', 'NewExpression'].includes(node.type)) setup.push(node)
      if (node.type === 'ReturnStatement' && node.argument) returns.push(node.argument)
    })
    if (callback.body.type !== 'BlockStatement') returns.push(callback.body)
    const teardown = []
    for (const expression of returns) {
      const cleanup = localFunction(expression)
      // Cleanup factories and external callbacks cannot be inspected here.
      const value = unwrap(expression)
      if (!cleanup && ['CallExpression', 'Identifier', 'ConditionalExpression', 'MemberExpression'].includes(value.type)
        && !releases.has(globalCall(value.callee)) && !['addEventListener', 'createObjectURL'].includes(member(value.callee))) return
      walk(cleanup?.body, node => { if (node.type === 'CallExpression') teardown.push(node) })
    }
    for (const node of setup) checkResource(node, teardown)
  })
}

function numeric(node) {
  node = unwrap(node)
  if (node.type === 'LogicalExpression' && node.operator === '&&') return numeric(node.left) ?? numeric(node.right)
  if (typeof node.value === 'number' || member(node) === 'length'
    || (node.type === 'UnaryExpression' && ['+', '-', '~'].includes(node.operator))
    || (node.type === 'BinaryExpression' && ['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>'].includes(node.operator))) return node
}

export default {
  rules: {
    'effect-cleanup': rule('Effect acquires {{resource}}; its cleanup must {{teardown}}.', effectCleanup),
    'no-async-effect-callback': rule('An effect must return cleanup synchronously. Start async work inside the callback.', (_source, report) =>
      effectCallbacks(callback => { if (callback.async) report(callback) })),
    'no-unsafe-html': rule('Do not enable raw HTML rendering or write HTML directly to the DOM.', (_source, report) => ({
      AssignmentExpression(node) {
        if (['innerHTML', 'outerHTML'].includes(member(node.left))) report(node)
      },
      CallExpression(node) {
        const name = member(node.callee)
        if (name === 'insertAdjacentHTML' || (['write', 'writeln'].includes(name) && node.callee.object.name === 'document')) report(node)
      },
      ImportDeclaration(node) {
        if (node.source.value === 'rehype-raw' && node.importKind !== 'type') report(node)
      },
      ImportExpression(node) {
        if (node.source.value === 'rehype-raw') report(node)
      },
    })),
    'no-random-key': rule('Use a stable identity for the React key, not time or randomness.', (_source, report) => ({
      'JSXAttribute[name.name="key"]'(node) {
        walk(node.value, child => {
          if (!['CallExpression', 'NewExpression'].includes(child.type)) return
          const { callee } = child
          const name = member(callee)
          const receiver = callee.object?.name
          if ((child.type === 'NewExpression' && callee.name === 'Date')
            || (receiver === 'Math' && name === 'random') || (receiver === 'Date' && name === 'now')
            || (receiver === 'crypto' && ['randomUUID', 'getRandomValues'].includes(name))) report(child)
        })
      },
    })),
    'no-numeric-jsx-condition': rule('Compare the numeric condition explicitly so React does not render zero.', (_source, report) => ({
      JSXExpressionContainer(node) {
        if (!['JSXElement', 'JSXFragment'].includes(node.parent.type)) return
        const expression = unwrap(node.expression)
        if (expression.type !== 'LogicalExpression' || expression.operator !== '&&') return
        const condition = numeric(expression.left)
        if (condition) report(condition)
      },
    })),
  },
}
