// Regenerate the native response validators from the installed Effect clients.
// Both package families expose JSON Schema, through different Effect versions.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'

const load = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const root4 = process.argv[2] ?? 'target/effect-reference/node_modules'
const root3 = process.argv[3] ?? 'target/effect-google-reference/node_modules'
const v4 = load(root4)
const v3 = load(root3)
const { Schema } = await v4('effect')
const { JSONSchema, SchemaAST } = await v3('effect')
const anthropic = await v4('@effect/ai-anthropic/Generated')
const google = await v3('@effect/ai-google/Generated')
const events = ['BetaMessageStartEvent', 'BetaMessageDeltaEvent', 'BetaMessageStopEvent',
  'BetaContentBlockStartEvent', 'BetaContentBlockDeltaEvent', 'BetaContentBlockStopEvent', 'BetaErrorResponse']
const claude = Schema.toJsonSchemaDocument(Schema.Union([anthropic.BetaMessage, ...events.map(k => anthropic[k])]))
const gemini = JSONSchema.make(google.GenerateContentResponse)
const rules = new Map()
const intern = new Map()
const upper = name => name.replace(/(?:^|_)([a-z])/g, (_,c) => c.toUpperCase())
const args = 'inout doc, n, project'
const literals = values => 'Ok(doc.kind(n) == JSON_STR && one_of(doc.str_slice(n), [' + values.map(v => JSON.stringify(v)).join(', ') + ']))'

function emit(schema, suggested, isGoogle) {
  const defs = isGoogle ? gemini.$defs : claude.definitions
  if (schema.$ref) {
    const key = schema.$ref.split('/').pop()
    return emit(defs[key], key, isGoogle)
  }
  if (!schema.enum && !schema.pattern && !schema.maxLength && !schema.minLength &&
      ['string', 'null', 'boolean', 'number'].includes(schema.type)) {
    suggested = upper(schema.type) + 'Value'
    schema = { type: schema.type }
  } else if (schema.type === 'integer') {
    suggested = 'Integer' + (schema.exclusiveMinimum === 0 ? 1 : schema.minimum >= 0 ? schema.minimum : 'Value')
    schema = { type: 'integer', minimum: schema.exclusiveMinimum === 0 ? 1 : schema.minimum }
  } else if (schema.type === 'object' && !Object.keys(schema.properties ?? {}).length && !schema.additionalProperties?.$ref) {
    suggested = 'JsonObject'
    schema = { type: 'object' }
  }
  const id = (isGoogle ? 'g' : 'a') + JSON.stringify(schema, (k,v) =>
    ['description','title','default','examples'].includes(k) && typeof v !== 'object' ? undefined : v)
  if (intern.has(id)) return intern.get(id)
  const name = isGoogle ? 'Google' + suggested
    .replace('GenerateContentResponseCandidatesItemContentPartsItem', 'Part')
    .replace('GenerateContentResponseCandidatesItem', 'Candidate')
    .replace('GenerateContentResponseUsageMetadata', 'Usage')
    : suggested
  if (rules.has(name)) throw new Error('conflicting rule ' + name)
  intern.set(id, name)
  rules.set(name, '')
  const sub = (s, suffix) => 'Shape.' + emit(s, suggested + suffix, isGoogle)
  let rule
  const union = schema.oneOf ?? schema.anyOf
  if (schema.enum) {
    if (!schema.enum.every(x => typeof x === 'string')) throw new Error(name)
    rule = literals(schema.enum)
  } else if (union) {
    if (union.every(x => x.enum)) rule = literals(union.flatMap(x => x.enum))
    else if (union.every(x => x.type === 'string') && union.some(x => !x.enum && !x.pattern && !x.minLength && !x.maxLength)) {
      rule = 'Ok(doc.kind(n) == JSON_STR)'
    } else {
      const choices = union.map((t,i) => sub(t, 'Case' + i))
      rule = 'alternatives(' + args + ', ' + !!schema.oneOf + ', [\n            ' + choices.join(',\n            ') + ',\n        ])'
    }
  } else if (schema.type === 'object' && schema.properties && Object.keys(schema.properties).length) {
    const fields = Object.entries(schema.properties).map(([key, member]) => {
      const required = schema.required?.includes(key) ?? false
      // optionalWith(nullable) drops explicit null, whereas Anthropic preserves it.
      const omit = isGoogle && !required && member.anyOf?.length === 2 && member.anyOf[1].type === 'null'
      const type = sub(omit ? member.anyOf[0] : member, upper(key))
      const mode = required ? 'Required' : omit ? 'OmitNull' : 'Optional'
      return 'property(' + JSON.stringify(key) + ', ' + type + ', Presence.' + mode + ')'
    })
    rule = 'record(' + args + ', ' + !!schema.allOf + ', [\n            ' + fields.join(',\n            ') + ',\n        ])'
  } else if (schema.type === 'object') {
    rule = schema.additionalProperties?.$ref
      ? 'collection(' + args + ', ' + sub(schema.additionalProperties, 'Value') + ', true)'
      : 'Ok(doc.kind(n) == JSON_OBJECT)'
  } else if (schema.type === 'array' && !schema.items) {
    rule = 'Ok(doc.kind(n) == JSON_ARRAY)'
  } else if (schema.type === 'array') {
    rule = 'collection(' + args + ', ' + sub(schema.items, 'Item') + ', false)'
  } else if (schema.type === 'integer') {
    const min = schema.exclusiveMinimum === 0 ? 1 : (schema.minimum ?? -9007199254740991)
    rule = 'Ok(integer(doc, n, ' + min + '.0f64))'
  } else if (schema.type === 'string') {
    const pattern = schema.pattern ?? ''
    if (pattern && !['^srvtoolu_[a-zA-Z0-9_]+$', '^[a-zA-Z0-9_-]+$', '^[a-zA-Z0-9_-]{1,256}$', '^[a-zA-Z0-9_-]{1,128}$'].includes(pattern)) throw new Error(pattern)
    rule = pattern || schema.minLength || schema.maxLength
      ? 'Ok(text_field(doc, n, ' + (schema.minLength ?? 0) + 'usize, ' + (schema.maxLength ? schema.maxLength + 'usize' : 'usize.MAX') + ', ' + !!pattern + ', ' + pattern.startsWith('^srv') + '))'
      : 'Ok(doc.kind(n) == JSON_STR)'
  } else if (schema.type === 'number') rule = 'Ok(doc.as_f64(n) != None)'
  else if (schema.type === 'null') rule = 'Ok(doc.kind(n) == JSON_NULL)'
  else if (schema.type === 'boolean') rule = 'Ok(doc.kind(n) == JSON_BOOL)'
  else if (!schema.type && !schema.properties) rule = 'Ok(true)'
  else throw new Error(JSON.stringify(schema))
  rules.set(name, rule)
  return name
}

emit(claude.schema.anyOf[0], 'BetaMessage', false)
emit({ anyOf: claude.schema.anyOf.slice(1) }, 'MessageStreamEvent', false)
emit(gemini, 'GenerateContentResponse', true)
const nativeCount = rules.size

// The two lazy edges of Google's recursive Schema have no identifier in
// 0.16. Name the edges for JSON Schema export, leaving the SDK files intact.
const seen = new Set()
function identifyRecursiveFields(node) {
  if (!node || typeof node !== 'object' || seen.has(node)) return
  seen.add(node)
  if (SchemaAST.isSuspend(node)) {
    if (node.f() === google.Schema.ast) {
      node.annotations = { ...node.annotations, [SchemaAST.IdentifierAnnotationId]: 'Schema' }
    }
    return
  }
  Object.values(node).forEach(identifyRecursiveFields)
}
identifyRecursiveFields(google.Schema.ast)

const write = (name, lines) => {
  const file = ['// Generated by node tools/ai_client_schemas.mjs. See native_messages.derp for the decoder.',
    ...lines, ''].join('\n')
  if (file.split('\n').length > 3000) throw new Error('Split module ' + name)
  writeFileSync(new URL('../libs/ai/src/' + name + '.derp', import.meta.url), file)
}
const schemaFor = (key, isGoogle) => {
  const document = isGoogle ? JSONSchema.make(google[key]) : Schema.toJsonSchemaDocument(anthropic[key])
  const target = isGoogle ? gemini.$defs : claude.definitions
  Object.assign(target, isGoogle ? document.$defs : document.definitions)
  return emit(isGoogle ? document : document.schema, key, isGoogle)
}

// Read only the generated constructors. An unrecognized route, body, or
// response must fail generation instead of quietly dropping an operation.
function operations(provider, root, count) {
  const isGoogle = provider === 'Google'
  const source = readFileSync(resolve(root, '@effect/ai-' + provider.toLowerCase(), 'src/Generated.ts'), 'utf8')
  const methods = source.slice(source.indexOf('export const make = ')).split(/^    "(\w+)": \(/m)
  if (methods.length !== 2 * count + 1) throw new Error('Unexpected ' + provider + ' method count: ' + (methods.length - 1) / 2)
  const entries = []
  for (let i = 1; i < methods.length; i += 2) {
    const key = methods[i]
    const method = methods[i + 1].split('\n  }\n}')[0]
    const verb = method.match(/HttpClientRequest\.(get|post|del(?:ete)?|patch)\b/)?.[1]
    const path = isGoogle
      ? method.match(/`(\/v1beta\/[^`]+)`/)?.[1].replace(/\$\{\w+\}/g, '{}')
      : method.replace(/"\s*\+\s*__encodePathParam\(\w+\)\s*\+\s*"/g, '{}').match(/"(\/v1\/[^"]+)"/)?.[1]
    const query = method.match(/setUrlParams\(\{([^}]+)\}/)?.[1] ?? ''
    const keys = [...query.matchAll(/"([^"]+)":/g)].map(m => m[1])
    const body = method.match(/HttpClientRequest\.body(\w+)/)?.[1]
    const kind = body === undefined ? 'Empty' : body === 'FormDataRecord' ? 'Multipart'
      : ['JsonUnsafe', 'UnsafeJson'].includes(body) ? 'Json' : undefined
    const reply = method.match(/"2xx": decodeSuccess\((\w+)\)/)?.[1]
    const binary = method.includes('decodeBinary') || method.includes('binaryRequest')
    if (!verb || !path || !kind || (!reply && !binary) || (query && !keys.length)) throw new Error(key)
    // Streaming binary requests use filterStatusOk. Only their buffered
    // counterparts can return an operation-specific decoded rejection.
    if (binary && key.endsWith('Stream')) {
      const previous = entries.at(-1)
      if (previous.name + 'Stream' !== upper(key) || previous.path !== path || previous.verb !== verb) throw new Error(key)
    }
    const error = method.match(/"4xx": decodeError\(\s*"(\w+)",\s*(\w+)/)
    if (!isGoogle && !key.endsWith("Stream") && (!error || error[1] !== error[2])) throw new Error(key)
    entries.push({name: upper(key), tag: error?.[1], path, verb, kind, keys, beta: method.includes('"anthropic-beta":'),
      reply: reply ? 'Some(Shape.' + schemaFor(reply, isGoogle) + ')' : 'None'})
  }
  const type = provider + 'Operation'
  const lines = [
    'import std.linux.reactor.{Cancellation};',
    'import errors.{AiError};',
    'import shapes.{Shape};',
    'import options.{Options, Protocol};',
    'import service_client.{ClientResponse, ClientService};',
    'import operations.{OperationInput, BodyKind, execute_operation' +
      (isGoogle ? '' : ', AnthropicFailure, decode_anthropic') + '};',
    '', 'pub enum ' + type + ' {', ...entries.map(e => '    ' + e.name + ','), '}', '',
    'impl ' + type + ' {',
    '    pub fn execute(self, input: OperationInput, options: Options, stop: Cancellation)',
    '        -> Result[ClientResponse, ' + (isGoogle ? 'AiError' : 'AnthropicFailure') + '] can(Alloc, Block, Ffi, ClientService) {',
    '        ensure(ClientService.protocol() == Protocol.' + provider + ', ' +
      (isGoogle ? 'AiError.Unsupported' : 'AnthropicFailure.Client(AiError.Unsupported)') + ');',
    isGoogle ? '        return match self {' : '        let opened = match self {',
    ...entries.map(e => '            ' + type + '.' + e.name + ' => execute_operation(input, options, stop,\n' +
      '                "' + (e.verb === 'del' ? 'DELETE' : e.verb.toUpperCase()) + '", ' + JSON.stringify(e.path.split('{}')) +
      ', BodyKind.' + e.kind + ', ' + JSON.stringify(e.keys) + ', ' + e.beta + ', ' + e.reply + ', ' +
      (e.tag ? 'Some(Shape.' + schemaFor(e.tag, false) + ')' : 'None') + '),'),
    '        };',
    ...isGoogle ? [] : ['        return decode_anthropic(self, move opened);', '    }', '',
      '    pub fn error_tag(self) -> Slice[u8] {', '        return match self {',
      ...entries.map(e => '            ' + type + '.' + e.name + ' => "' + (e.tag ?? '') + '",'),
      '        };'],
    '    }', '}'
  ]
  write(provider.toLowerCase() + '_operations', lines)
}
operations('Google', root3, 80)
operations('Anthropic', root4, 53)

// Keep each match small enough for view analysis and recursive evaluation.
const groups = []
const entries = [...rules]
for (const part of [entries.slice(0, nativeCount), entries.slice(nativeCount)]) {
  for (let i = 0; i < part.length; i += 24) groups.push(part.slice(i, i + 24))
}
const signature = '(self, inout doc: JsonDoc, n: u32, project: bool) -> Result[bool, AiError] can(Alloc) {'
const imports = [
  'import std.codec.json_dom.{JsonDoc, JSON_STR, JSON_NULL, JSON_OBJECT, JSON_ARRAY, JSON_BOOL};',
  'import native_messages.{record, alternatives, collection, property, Presence, integer, text_field};',
  'import openai_schema.{one_of};',
  'import errors.{AiError};'
]
const bodies = groups.map((group,i) => [
  '', '    fn group_' + i + signature, '        return match self {',
  ...group.map(([key, rule]) => '            Shape.' + key + ' => ' + rule.replaceAll('\n', '\n    ') + ','),
  '            _ => Err(AiError.InvalidResponse),', '        };', '    }'
])
const nativeGroups = Math.ceil(nativeCount / 24)
const companion = [...imports, 'import shapes.{Shape};', '', 'impl Shape {']
write('native_shapes', [...companion, ...bodies.slice(0, nativeGroups).flat(), '}'])
write('operation_shapes', [...companion, ...bodies.slice(nativeGroups).flat(), '}'])
write('shapes', [
  'import std.codec.json_dom.{JsonDoc};', 'import errors.{AiError};',
  'import native_shapes;', 'import operation_shapes;', '', 'pub enum Shape {',
  ...[...rules.keys()].map(k => '    ' + k + ','),
  '}', '', 'impl Shape {',
  '    pub fn check' + signature,
  '        return match self {',
  ...groups.map((group,i) => '            ' + group.map(([k],j) => (j && j % 4 === 0 ? '\n            ' : '') + 'Shape.' + k).join(' | ').replaceAll(' | \n', ' |\n') +
    ' => self.group_' + i + '(' + args + '),'),
  '        };', '    }', '}'
])
