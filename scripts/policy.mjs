import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { parameterLimits } from './architecture.mjs'

const functions = 'FunctionDeclaration, FunctionExpression, ArrowFunctionExpression'
const signatures = 'TSDeclareFunction, TSEmptyBodyFunctionExpression, TSFunctionType, TSConstructorType, TSMethodSignature, TSCallSignatureDeclaration, TSConstructSignatureDeclaration'
const structures = 'IfStatement, ConditionalExpression, ForStatement, ForInStatement, ForOfStatement, WhileStatement, DoWhileStatement, SwitchStatement, CatchClause'
const structureTypes = new Set(structures.split(', '))

function rule(message, create) {
  return {
    meta: { type: 'problem', schema: [], messages: { violation: message } },
    create(context) {
      return create(context, (node, data) => context.report({ node, messageId: 'violation', data }))
    },
  }
}

function cognitiveComplexity(_context, report) {
  const scopes = []
  const seen = new WeakSet()
  function add(node, nested = false) {
    const scope = scopes.at(-1)
    if (!scope) return
    scope.score++
    if (!nested) return
    for (let child = node; child.parent && child.parent !== scope.node; child = child.parent) {
      const parent = child.parent
      if (!structureTypes.has(parent.type)) continue
      if (parent.body === child || parent.consequent === child || child.type === 'SwitchCase'
        || (parent.alternate === child && (parent.type !== 'IfStatement' || child.type !== 'IfStatement'))) {
        scope.score++
      }
    }
  }
  function structure(node) {
    const elseIf = node.type === 'IfStatement' && node.parent?.type === 'IfStatement' && node.parent.alternate === node
    add(node, !elseIf)
    if (node.type === 'IfStatement' && node.alternate && node.alternate.type !== 'IfStatement') add(node)
  }
  return {
    ...Object.fromEntries(functions.split(', ').flatMap(type => [
      [type, node => scopes.push({ node, score: 0 })],
      [`${type}:exit`, node => {
        const { score } = scopes.pop()
        if (score > 15) report(node.id ?? node, { score })
      }],
    ])),
    [structures]: structure,
    'BreakStatement[label], ContinueStatement[label]': node => add(node),
    LogicalExpression(node) {
      if (seen.has(node)) return
      let previous
      function visit(expression) {
        if (expression.type !== 'LogicalExpression') return
        seen.add(expression)
        visit(expression.left)
        if (node.parent?.type !== 'JSXExpressionContainer'
          && expression.operator === '&&' && previous !== expression.operator) add(expression)
        previous = expression.operator
        visit(expression.right)
      }
      visit(node)
    },
  }
}

function duplicateStrings({ sourceCode }, report) {
  const occurrences = new Map()
  const ignoredParents = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration',
    'ImportExpression', 'ExpressionStatement', 'TSLiteralType', 'JSXAttribute', 'MemberExpression'])
  return {
    Literal(node) {
      if (typeof node.value !== 'string' || node.value === 'application/json') return
      const text = node.value.trim()
      const { parent } = node
      if (text.length < 10 || /^\w*$/.test(text) || ignoredParents.has(parent.type)
        || (parent.type === 'Property' && parent.key === node)
        || (parent.type === 'CallExpression' && sourceCode.getText(parent.callee) === 'require')) return
      const nodes = occurrences.get(text) ?? []
      nodes.push(node)
      occurrences.set(text, nodes)
    },
    'Program:exit'() {
      for (const nodes of occurrences.values()) {
        if (nodes.length >= 5) report(nodes[0], { count: nodes.length })
      }
    },
  }
}

function identicalFunctions({ sourceCode }, report) {
  const bodies = new Map()
  return {
    [functions](node) {
      if (node.type !== 'FunctionDeclaration'
        && !['VariableDeclarator', 'MethodDefinition'].includes(node.parent.type)) return
      const body = node.body
      if (!body) return
      const tokens = sourceCode.getTokens(body)
      const firstContent = tokens[tokens[0]?.value === '{' ? 1 : 0]
      const lastContent = tokens.at(tokens.at(-1)?.value === '}' ? -2 : -1)
      if (!firstContent || !lastContent || lastContent.loc.end.line - firstContent.loc.start.line < 2) return
      const key = JSON.stringify([body.type, tokens.map(token => token.value)])
      const first = bodies.get(key)
      if (first) report(node.id ?? node, { line: first.loc.start.line })
      else bodies.set(key, node)
    },
  }
}

function collapsibleIf(_context, report) {
  return {
    IfStatement(node) {
      if (node.alternate) return
      const branch = node.consequent
      const nested = branch.type === 'BlockStatement' && branch.body.length === 1 ? branch.body[0] : branch
      if (nested.type === 'IfStatement' && !nested.alternate) report(nested)
    },
  }
}

function immediateReturn(_context, report) {
  return {
    BlockStatement({ body }) {
      for (let index = 1; index < body.length; index++) {
        const statement = body[index]
        const declaration = body[index - 1]
        if (statement.type !== 'ReturnStatement' || statement.argument?.type !== 'Identifier'
          || declaration.type !== 'VariableDeclaration' || declaration.declarations.length !== 1) continue
        const { id, init } = declaration.declarations[0]
        // A type annotation can affect contextual typing of the initializer.
        if (init && id.type === 'Identifier' && !id.typeAnnotation && id.name === statement.argument.name) {
          report(statement)
        }
      }
    },
  }
}

function staticValue(node) {
  if (node?.type === 'Literal') return node.value
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
  if (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression') return staticValue(node.expression)
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticValue(node.left)
    const right = staticValue(node.right)
    if (typeof left === 'string' && typeof right === 'string') return left + right
  }
}

function regexChecks(context, report, unsafe) {
  const isSafe = unsafe ? createRequire(resolve(context.cwd, 'package.json'))('safe-regex2') : null
  function check(node, pattern) {
    if (unsafe ? typeof pattern === 'string' && !isSafe(pattern) : pattern === undefined) report(node)
  }
  return {
    Literal(node) {
      if (unsafe && node.regex) check(node, node.regex.pattern)
    },
    ':matches(CallExpression, NewExpression)[callee.name="RegExp"]'(node) {
      const argument = node.arguments[0]
      if (argument && !argument.regex) check(argument, staticValue(argument))
    },
  }
}

const processModules = new Set(['child_process', 'node:child_process'])
const shells = new Set(['exec', 'execSync'])

function childProcess(_context, report) {
  const namespaces = new Set()
  const commands = new Set()
  function isRequire(node) {
    return node?.type === 'CallExpression' && node.callee.name === 'require'
      && processModules.has(staticValue(node.arguments[0]))
  }
  function memberName(node) {
    return node.computed ? staticValue(node.property) : node.property.name
  }
  function isShell(node) {
    return node?.type === 'MemberExpression' && shells.has(memberName(node))
      && (namespaces.has(node.object.name) || isRequire(node.object))
  }
  const calls = []
  return {
    ImportDeclaration(node) {
      if (!processModules.has(node.source.value) || node.importKind === 'type') return
      for (const specifier of node.specifiers) {
        if (specifier.importKind === 'type') continue
        if (specifier.type !== 'ImportSpecifier') namespaces.add(specifier.local.name)
        else if (shells.has(specifier.imported.name ?? specifier.imported.value)) commands.add(specifier.local.name)
      }
    },
    VariableDeclarator({ id, init }) {
      if (id.type === 'Identifier' && isShell(init)) commands.add(id.name)
      if (!isRequire(init)) return
      if (id.type === 'Identifier') namespaces.add(id.name)
      if (id.type === 'ObjectPattern') {
        for (const property of id.properties) {
          if (shells.has(property.key?.name ?? property.key?.value) && property.value.type === 'Identifier') {
            commands.add(property.value.name)
          }
        }
      }
    },
    CallExpression(node) { calls.push(node) },
    'Program:exit'() {
      for (const node of calls) {
        if ((commands.has(node.callee.name) || isShell(node.callee)) && node.arguments.length
          && typeof staticValue(node.arguments[0]) !== 'string') report(node)
      }
    },
  }
}

function comments({ sourceCode }, report) {
  return {
    Program() {
      for (const comment of sourceCode.getAllComments()) {
        if (comment.type === 'Shebang' || comment.type === 'Hashbang') continue
        const content = comment.value.split('\n').map(line => line.replace(/^\s*\*?\s*/, '')).join('\n')
        if (!/^\s*(?:WHY:|DESIGN:)/.test(content) && !/^\s*@(license|preserve)\b/m.test(content)) report(comment)
      }
    },
  }
}

function maxParams(_context, report) {
  return {
    [`${functions}, ${signatures}`](node) {
      const constructor = node.parent?.kind === 'constructor' || node.type === 'TSConstructorType'
        || node.type === 'TSConstructSignatureDeclaration'
      const max = constructor ? parameterLimits.constructor : parameterLimits.func
      const count = node.params.length - Number(node.params[0]?.type === 'Identifier' && node.params[0].name === 'this')
      if (count > max) report(node.id ?? node, { max, count })
    },
  }
}

const directIdentifierParents = new Set([
  'ImportDefaultSpecifier', 'ImportNamespaceSpecifier', 'RestElement', 'FunctionExpression',
  'ArrowFunctionExpression', 'ClassDeclaration', 'FunctionDeclaration', 'MethodDefinition',
  'PropertyDefinition', 'CatchClause', 'ArrayPattern',
])
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function isImportOption(property) {
  while (property.type === 'Property' && !property.computed && property.parent.type === 'ObjectExpression') {
    const object = property.parent
    property = object.parent
    if (property.type === 'ImportExpression') return property.options === object
    if (property.type !== 'Property' || property.value !== object) return false
  }
  return false
}

function namesIdentifier(node) {
  const parent = node.parent
  switch (parent.type) {
    case 'VariableDeclarator': return parent.id === node
    case 'AssignmentPattern': return parent.left === node
    case 'ImportSpecifier':
      return parent.local === node && (parent.imported.name ?? parent.imported.value) !== node.name
    case 'Property':
      if (parent.parent.type === 'ObjectPattern') {
        return (parent.value.name === parent.key.name ? parent.key : parent.value) === node
      }
      return !parent.computed && parent.key.name === node.name && !isImportOption(parent)
    case 'MemberExpression': {
      if (parent.computed) return false
      const target = parent.parent
      if (target.type === 'AssignmentExpression') return target.left === parent
      if (target.type !== 'Property' || target.value !== parent) return false
      const pattern = target.parent
      return pattern.type === 'ObjectPattern' && pattern.parent.left === pattern
    }
    default: return directIdentifierParents.has(parent.type)
  }
}

function idLength(_context, report) {
  const checked = new Set()
  return {
    'Identifier, PrivateIdentifier'(node) {
      const { name, range } = node
      if (name.length > 1 && graphemes.segment(name).containing(name.length - 1)?.index > 0) return
      if (!namesIdentifier(node) || checked.has(range[0])) return
      checked.add(range[0])
      report(node, { name })
    },
  }
}

export const policy = {
  rules: {
    'cognitive-complexity': rule('Reduce cognitive complexity from {{score}} to 15 or less.', cognitiveComplexity),
    'no-duplicate-string': rule('Extract a constant for this string repeated {{count}} times.', duplicateStrings),
    'no-identical-functions': rule('This function duplicates the implementation on line {{line}}.', identicalFunctions),
    'no-collapsible-if': rule('Combine this condition with the enclosing if.', collapsibleIf),
    'prefer-immediate-return': rule('Return the expression directly instead of assigning it first.', immediateReturn),
    'detect-unsafe-regex': rule('This regular expression may take exponential time.', (context, report) => regexChecks(context, report, true)),
    'detect-non-literal-regexp': rule('Avoid constructing a regular expression from a dynamic pattern.', (context, report) => regexChecks(context, report, false)),
    'detect-eval-with-expression': rule('Do not evaluate a dynamic expression.', (_context, report) => ({
      'CallExpression[callee.name="eval"]'(node) {
        if (node.arguments.length && staticValue(node.arguments[0]) === undefined) report(node)
      },
    })),
    'detect-object-injection': rule('Validate dynamic property keys before indexing objects.', (_context, report) => ({
      'MemberExpression[computed=true][property.type="Identifier"]': node => report(node),
    })),
    'detect-child-process': rule('Avoid passing a dynamic command to child_process.exec or execSync.', childProcess),
    'no-comments': rule('Remove this comment or mark necessary rationale with WHY: or DESIGN:.', comments),
    'better-max-params': rule('Use a named options object: {{count}} parameters exceed the limit of {{max}}.', maxParams),
    'id-length': rule('Use a descriptive identifier instead of "{{name}}".', idLength),
  },
}

const warnings = new Set(['detect-object-injection', 'detect-non-literal-regexp', 'detect-child-process'])
export const policyRules = Object.fromEntries(Object.keys(policy.rules).map(name => [
  `policy/${name}`, warnings.has(name) ? 'warn' : 'error',
]))
