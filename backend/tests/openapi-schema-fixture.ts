type Schema = Record<string, unknown>

function isRecord(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'object': return isRecord(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'null': return value === null
    default: throw new Error(`Unsupported OpenAPI schema type: ${String(type)}`)
  }
}

export function createOpenApiValidator(document: Schema): (schema: Schema, value: unknown) => boolean {
  const merge = (base: Schema, extra: Schema): Schema => {
    const result = { ...base, ...extra }
    const baseProperties = isRecord(base.properties) ? base.properties : {}
    const extraProperties = isRecord(extra.properties) ? extra.properties : {}
    if (Object.keys(baseProperties).length > 0 || Object.keys(extraProperties).length > 0) {
      result.properties = { ...baseProperties, ...extraProperties }
    }
    if (Array.isArray(base.required) || Array.isArray(extra.required)) {
      result.required = [...new Set([
        ...(Array.isArray(base.required) ? base.required : []),
        ...(Array.isArray(extra.required) ? extra.required : []),
      ])]
    }
    return result
  }

  const resolve = (schema: Schema): Schema => {
    if (typeof schema.$ref !== 'string') return schema
    let target: unknown = document
    for (const part of schema.$ref.replace(/^#\//, '').split('/')) {
      target = isRecord(target) ? target[part] : undefined
    }
    if (!isRecord(target)) throw new Error(`Unresolved OpenAPI reference: ${schema.$ref}`)
    const base = resolve(target)
    const siblings = { ...schema }
    delete siblings.$ref
    return Object.keys(siblings).length === 0 ? base : merge(base, siblings)
  }

  const valid = (raw: Schema, value: unknown): boolean => {
    const schema = resolve(raw)
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type]
      if (!types.some(type => matchesType(type, value))) return false
    }
    if ('const' in schema && value !== schema.const) return false
    if (Array.isArray(schema.enum) && !schema.enum.some(entry => entry === value)) return false
    if (Array.isArray(schema.allOf) && !schema.allOf.every(entry => isRecord(entry) && valid(entry, value))) return false
    if (Array.isArray(schema.anyOf) && !schema.anyOf.some(entry => isRecord(entry) && valid(entry, value))) return false
    if (Array.isArray(schema.oneOf)) {
      let matches = 0
      for (const entry of schema.oneOf) {
        if (isRecord(entry) && valid(entry, value)) matches++
      }
      if (matches !== 1) return false
    }
    if (isRecord(schema.not) && valid(schema.not, value)) return false
    if (isRecord(schema.if)) {
      if (valid(schema.if, value)) {
        if (isRecord(schema.then) && !valid(schema.then, value)) return false
      } else if (isRecord(schema.else) && !valid(schema.else, value)) return false
    }
    if (isRecord(value)) {
      if (Array.isArray(schema.required) && !schema.required.every(key => typeof key === 'string' && key in value)) return false
      const properties = isRecord(schema.properties) ? schema.properties : {}
      for (const [key, property] of Object.entries(properties)) {
        if (key in value && isRecord(property) && !valid(property, value[key])) return false
      }
      const extras = Object.keys(value).filter(key => !(key in properties))
      if (schema.additionalProperties === false && extras.length > 0) return false
      if (isRecord(schema.additionalProperties) && !extras.every(key => valid(schema.additionalProperties as Schema, value[key]))) return false
      if (schema.unevaluatedProperties === false && extras.length > 0) return false
      if (isRecord(schema.unevaluatedProperties) && !extras.every(key => valid(schema.unevaluatedProperties as Schema, value[key]))) return false
    }
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false
      if (isRecord(schema.items) && !value.every(entry => valid(schema.items as Schema, entry))) return false
    }
    if (typeof value === 'string') {
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false
      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false
      if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false
    }
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum) return false
      if (typeof schema.maximum === 'number' && value > schema.maximum) return false
    }
    return true
  }

  return valid
}
