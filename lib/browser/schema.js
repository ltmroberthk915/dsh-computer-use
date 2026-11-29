// lib/browser/schema.js — registry-ready JSON Schema for the browser tools.
//
// WHY THIS EXISTS (measured regression, 2026-11-28). The desktop tools are handed to
// `defineTool()` from `@deepseek-ai/dsh-tools`, which compiles their `parameters` PROPERTY MAP into
// the schema the registry actually serves. The browser tools were registered as raw definitions, so
// what reached `ctx.tools.register()` was still the property map — `{tab, snapshot, steps, …}` — a
// top-level object with no `type`, no `properties` and no `required`. On DSH 0.2.2-rc.5 the registry
// expects a registry-ready JSON Schema, so the projection was not a tool signature at all: a model
// saw undocumented parameters and an empty required list.
//
// TWO SOURCES OF TRUTH WOULD DRIFT, so this module keeps ONE: the property map stays the readable
// input (it is what `defineTool` wants too), and `toJsonSchema()` is the exact projection used when
// no compiler is available. When the real `defineTool` IS provided, its output is used instead —
// and `ensureObjectSchema()` checks it, so a compiler that returned a non-schema cannot silently
// reach the registry.

/** Property types this surface emits, and the JSON-Schema node each one becomes. */
function node (spec) {
  const out = {}
  const type = spec?.type
  if (type === 'string') out.type = 'string'
  else if (type === 'number' || type === 'integer') out.type = 'number'
  else if (type === 'boolean') out.type = 'boolean'
  else if (type === 'array') {
    out.type = 'array'
    out.items = spec.items ? node(spec.items) : { type: 'string' }
  } else if (type === 'object') {
    out.type = 'object'
    const properties = {}
    const required = []
    for (const [key, child] of Object.entries(spec.properties ?? {})) {
      properties[key] = node(child)
      if (child?.required === true) required.push(key)
    }
    out.properties = properties
    if (required.length) out.required = required
    out.additionalProperties = spec.additionalProperties === true
  } else {
    // An undeclared type is a string: the model may still pass it and the tool validates.
    out.type = 'string'
  }
  if (Array.isArray(spec?.enum) && spec.enum.length) out.enum = [...spec.enum]
  if (typeof spec?.description === 'string' && spec.description) out.description = spec.description
  return out
}

/**
 * Project a property map into a registry-ready object schema.
 *
 * `required` on a property entry becomes the schema's `required` array; every other member is the
 * JSON-Schema node for that property. `additionalProperties:false` is deliberate: an unknown
 * argument is a mistake by the caller, not something to forward to a page.
 */
export function toJsonSchema (parameters = {}) {
  const properties = {}
  const required = []
  for (const [name, spec] of Object.entries(parameters ?? {})) {
    properties[name] = node(spec)
    if (spec?.required === true) required.push(name)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false }
}

/** Is this already a schema a registry can serve? */
export function isObjectSchema (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    value.type === 'object' && !!value.properties && typeof value.properties === 'object' &&
    !Array.isArray(value.properties)
}

/**
 * Guarantee `definition.parameters` is a servable schema.
 *
 * A compiler that returned something else is a bug in the wiring, not a reason to ship a tool with
 * no signature: the property map is still at hand, so the projection is used and the failure is
 * reported through `onProblem`.
 */
export function ensureObjectSchema (definition, parameters, onProblem) {
  if (isObjectSchema(definition?.parameters)) return definition
  onProblem?.(`defineTool returned no usable object schema for ${definition?.name ?? 'a tool'}; projecting the property map instead`)
  return { ...definition, parameters: toJsonSchema(parameters) }
}
