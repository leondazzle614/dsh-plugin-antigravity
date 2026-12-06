/**
 * JSON Schema cleaner for Google Antigravity Cloud Code (`v1internal`) / Gemini tool declarations.
 *
 * Flattens `$defs`/`$ref`, merges `allOf`, selects best branch from `anyOf`/`oneOf`,
 * migrates unsupported validation constraints into `description`, enforces lowercase types,
 * ensures empty objects have a placeholder property, and ensures arrays have valid `items`.
 */

type JsonObject = Record<string, unknown>

const ALLOWED_SCHEMA_FIELDS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'items',
  'enum',
  'title',
])

const CONSTRAINT_HINTS: readonly (readonly [string, string])[] = [
  ['minLength', 'minLen'],
  ['maxLength', 'maxLen'],
  ['pattern', 'pattern'],
  ['minimum', 'min'],
  ['maximum', 'max'],
  ['multipleOf', 'multipleOf'],
  ['exclusiveMinimum', 'exclMin'],
  ['exclusiveMaximum', 'exclMax'],
  ['minItems', 'minItems'],
  ['maxItems', 'maxItems'],
  ['propertyNames', 'propertyNames'],
  ['format', 'format'],
]

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T
  }
  const out: JsonObject = {}
  for (const [key, entry] of Object.entries(value as JsonObject)) {
    if (entry === '[undefined]' || entry === undefined) continue
    out[key] = deepClone(entry)
  }
  return out as T
}

function extractDefs(schema: JsonObject): JsonObject {
  const defs: JsonObject = {}
  if (isRecord(schema.$defs)) {
    Object.assign(defs, schema.$defs)
    delete schema.$defs
  }
  if (isRecord(schema.definitions)) {
    Object.assign(defs, schema.definitions)
    delete schema.definitions
  }
  return defs
}

function flattenRefs(node: unknown, defs: JsonObject, depth = 0): void {
  if (depth > 16 || Object.keys(defs).length === 0) return
  if (Array.isArray(node)) {
    for (const item of node) flattenRefs(item, defs, depth + 1)
    return
  }
  if (!isRecord(node)) return

  if (typeof node.$ref === 'string') {
    const ref = node.$ref
    delete node.$ref
    const refName = ref.split('/').pop() ?? ''
    const resolved = defs[refName]
    if (isRecord(resolved)) {
      for (const [k, v] of Object.entries(resolved)) {
        if (!(k in node)) {
          node[k] = deepClone(v)
        }
      }
      flattenRefs(node, defs, depth + 1)
    }
  }

  for (const value of Object.values(node)) {
    flattenRefs(value, defs, depth + 1)
  }
}

function scoreSchemaOption(val: unknown): number {
  if (!isRecord(val)) return 0
  const typeStr = typeof val.type === 'string' ? val.type.toLowerCase() : ''
  if ('properties' in val || typeStr === 'object') return 3
  if ('items' in val || typeStr === 'array') return 2
  if ('enum' in val || 'const' in val) return 1
  if (typeStr !== '' && typeStr !== 'null') return 1
  return 0
}

function extractBestSchemaFromUnion(unionArray: readonly unknown[]): JsonObject | undefined {
  let best: JsonObject | undefined
  let bestScore = -1
  for (const item of unionArray) {
    const score = scoreSchemaOption(item)
    if (score > bestScore && isRecord(item)) {
      bestScore = score
      best = item
    }
  }
  return best
}

function mergeAllOf(schema: JsonObject): void {
  if (!Array.isArray(schema.allOf)) return
  const branches = schema.allOf
  delete schema.allOf

  const mergedProps: JsonObject = {}
  const mergedRequired = new Set<string>()
  const otherFields: JsonObject = {}

  for (const branch of branches) {
    if (!isRecord(branch)) continue
    if (isRecord(branch.properties)) {
      Object.assign(mergedProps, branch.properties)
    }
    if (Array.isArray(branch.required)) {
      for (const r of branch.required) {
        if (typeof r === 'string') mergedRequired.add(r)
      }
    }
    for (const [k, v] of Object.entries(branch)) {
      if (k !== 'properties' && k !== 'required' && k !== 'allOf' && !(k in otherFields)) {
        otherFields[k] = v
      }
    }
  }

  for (const [k, v] of Object.entries(otherFields)) {
    if (!(k in schema)) schema[k] = deepClone(v)
  }

  if (Object.keys(mergedProps).length > 0) {
    const existingProps = isRecord(schema.properties) ? schema.properties : {}
    for (const [k, v] of Object.entries(mergedProps)) {
      if (!(k in existingProps)) existingProps[k] = deepClone(v)
    }
    schema.properties = existingProps
  }

  if (mergedRequired.size > 0) {
    const existingReq = Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : []
    const combined = new Set([...existingReq, ...mergedRequired])
    schema.required = [...combined]
  }
}

function migrateConstraints(schema: JsonObject): void {
  const hints: string[] = []
  for (const [key, label] of CONSTRAINT_HINTS) {
    const val = schema[key]
    if (val !== undefined && val !== null) {
      hints.push(`${label}: ${typeof val === 'object' ? JSON.stringify(val) : String(val)}`)
    }
  }
  if (hints.length > 0) {
    const suffix = ` [Constraint: ${hints.join(', ')}]`
    const desc = typeof schema.description === 'string' ? schema.description : ''
    if (!desc.includes(suffix)) {
      schema.description = `${desc}${suffix}`
    }
  }
}

function inferScalarType(val: unknown): string {
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'number'
  if (typeof val === 'boolean') return 'boolean'
  return 'string'
}

function cleanRecursive(value: unknown): unknown {
  if (!isRecord(value)) return value

  mergeAllOf(value)

  // Draft 2020-12 prefixItems -> items
  if ('prefixItems' in value) {
    if (Array.isArray(value.prefixItems) && value.prefixItems.length > 0) {
      if (!('items' in value) || value.items === null || typeof value.items === 'boolean') {
        const best = extractBestSchemaFromUnion(value.prefixItems)
        value.items = best ? deepClone(best) : { type: 'string' }
      }
    }
    delete value.prefixItems
  }

  // Detect nullable union branches before recursive child normalization turns `type: "null"` into `"string"`
  const initialTypeStr = typeof value.type === 'string' ? value.type.toLowerCase() : ''
  const rawUnion =
    initialTypeStr === '' || initialTypeStr === 'object'
      ? Array.isArray(value.anyOf)
        ? value.anyOf
        : Array.isArray(value.oneOf)
          ? value.oneOf
          : undefined
      : undefined
  const nullableFromUnion = Boolean(
    rawUnion?.some(
      (item) => isRecord(item) && typeof item.type === 'string' && item.type.toLowerCase() === 'null',
    ),
  )

  // Recursively clean properties / items
  if (isRecord(value.properties)) {
    for (const [k, prop] of Object.entries(value.properties)) {
      value.properties[k] = cleanRecursive(prop)
    }
  }

  if ('items' in value) {
    if (Array.isArray(value.items)) {
      const best = extractBestSchemaFromUnion(value.items)
      value.items = cleanRecursive(best ? deepClone(best) : { type: 'string' })
    } else if (isRecord(value.items)) {
      value.items = cleanRecursive(value.items)
    }
  }

  if (!('properties' in value) && !('items' in value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'anyOf' || k === 'oneOf') continue
      if (isRecord(v)) {
        value[k] = cleanRecursive(v)
      } else if (Array.isArray(v)) {
        value[k] = v.map((item) => (isRecord(item) ? cleanRecursive(item) : item))
      }
    }
  }

  // Merge anyOf / oneOf union branches when type is absent or object
  const typeStr = typeof value.type === 'string' ? value.type.toLowerCase() : ''
  const unionArray =
    typeStr === '' || typeStr === 'object'
      ? Array.isArray(value.anyOf)
        ? value.anyOf
        : Array.isArray(value.oneOf)
          ? value.oneOf
          : undefined
      : undefined

  if (unionArray && unionArray.length > 0) {
    const best = extractBestSchemaFromUnion(unionArray)
    if (best) {
      for (const [k, v] of Object.entries(best)) {
        if (k === 'properties' && isRecord(v)) {
          const targetProps = isRecord(value.properties) ? value.properties : {}
          for (const [pk, pv] of Object.entries(v)) {
            if (!(pk in targetProps)) targetProps[pk] = deepClone(pv)
          }
          value.properties = targetProps
        } else if (k === 'required' && Array.isArray(v)) {
          const existing = Array.isArray(value.required)
            ? value.required.filter((item): item is string => typeof item === 'string')
            : []
          const combined = new Set([
            ...existing,
            ...v.filter((item): item is string => typeof item === 'string'),
          ])
          value.required = [...combined]
        } else if (!(k in value)) {
          value[k] = deepClone(v)
        }
      }
      delete value.anyOf
      delete value.oneOf
      if (isRecord(value.properties)) {
        for (const [pk, pv] of Object.entries(value.properties)) {
          value.properties[pk] = cleanRecursive(pv)
        }
      }
      if ('items' in value && isRecord(value.items)) {
        value.items = cleanRecursive(value.items)
      }
    }
  }

  const looksLikeSchema =
    'type' in value ||
    'properties' in value ||
    'items' in value ||
    'enum' in value ||
    'const' in value ||
    'anyOf' in value ||
    'oneOf' in value ||
    'allOf' in value

  if (!looksLikeSchema) return value

  migrateConstraints(value)

  // Normalize const -> enum
  if ('const' in value) {
    const constVal = value.const
    if (!('enum' in value)) {
      value.enum = [constVal]
    } else if (typeof constVal === 'string' && Array.isArray(value.enum)) {
      value.enum = value.enum.filter((item) => item === constVal)
    }
    if (!('type' in value)) {
      value.type = inferScalarType(constVal)
    }
    delete value.const
  }

  // Strip disallowed fields
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SCHEMA_FIELDS.has(key)) {
      delete value[key]
    }
  }

  // Normalize type + nullable
  let isNullable = nullableFromUnion
  if ('type' in value) {
    let selectedType = ''
    if (typeof value.type === 'string') {
      const lower = value.type.toLowerCase()
      if (lower === 'null') {
        isNullable = true
        selectedType = 'string'
      } else {
        selectedType = lower
      }
    } else if (Array.isArray(value.type)) {
      for (const entry of value.type) {
        if (typeof entry !== 'string') continue
        const lower = entry.toLowerCase()
        if (lower === 'null') {
          isNullable = true
        } else if (!selectedType) {
          selectedType = lower
        }
      }
      if (!selectedType) selectedType = 'string'
    }
    value.type = selectedType || 'object'
  } else if ('properties' in value) {
    value.type = 'object'
  } else if ('items' in value) {
    value.type = 'array'
  } else if (Array.isArray(value.enum) && value.enum.length > 0) {
    value.type = inferScalarType(value.enum[0])
  } else if ('enum' in value) {
    value.type = 'string'
  } else {
    value.type = 'object'
  }

  // Gemini rejects empty object parameter schemas in VALIDATED mode
  if (value.type === 'object') {
    const props = isRecord(value.properties) ? value.properties : undefined
    if (!props || Object.keys(props).length === 0) {
      value.properties = {
        reason: {
          type: 'string',
          description: 'Reason for calling this tool',
        },
      }
      value.required = ['reason']
    }
  }

  // Arrays require a non-empty items object; non-arrays cannot carry items
  if (value.type === 'array') {
    if (!isRecord(value.items) || Object.keys(value.items).length === 0) {
      value.items = { type: 'string' }
    }
  } else {
    delete value.items
  }

  // Align required with existing properties
  if (isRecord(value.properties) && Array.isArray(value.required)) {
    const props = value.properties
    const validReq = value.required.filter(
      (item): item is string => typeof item === 'string' && item in props,
    )
    if (validReq.length > 0) {
      value.required = validReq
    } else {
      delete value.required
    }
  }

  if (isNullable) {
    const desc = typeof value.description === 'string' ? value.description : ''
    if (!desc.includes('nullable')) {
      value.description = desc ? `${desc} (nullable)` : '(nullable)'
    }
  }

  // Gemini requires string enum values
  if (Array.isArray(value.enum)) {
    let coerced = false
    value.enum = value.enum.map((item) => {
      if (typeof item === 'string') return item
      coerced = true
      return item === null || item === undefined ? 'null' : String(item)
    })
    if (coerced) {
      value.type = 'string'
    }
  }

  return value
}

/**
 * Return a freshly cloned, Antigravity/Gemini-safe JSON Schema object for a tool parameter schema.
 */
export function cleanAntigravityToolSchema(schema: Record<string, unknown> | undefined): JsonObject {
  if (!schema || !isRecord(schema)) {
    return {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Reason for calling this tool',
        },
      },
      required: ['reason'],
    }
  }
  const copy = deepClone(schema)
  const defs = extractDefs(copy)
  flattenRefs(copy, defs)
  const cleaned = cleanRecursive(copy)
  if (!isRecord(cleaned)) {
    return {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Reason for calling this tool',
        },
      },
      required: ['reason'],
    }
  }
  return cleaned
}
