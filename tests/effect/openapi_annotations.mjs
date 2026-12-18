import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Schema } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiClient, HttpApiMiddleware, HttpApiSecurity, OpenApi } = await import(req.resolve('effect/http-api'))

const get = HttpApiEndpoint.get('lookup', '/books/:id', {
  params: { id: Schema.String }, query: { q: Schema.optionalKey(Schema.String) },
  success: Schema.Struct({ title: Schema.String }).annotate({ identifier: 'Book' }),
  error: Schema.Struct({ reason: Schema.String }).annotate({ identifier: 'BookError' }),
}).annotateMerge(OpenApi.annotations({
  deprecated: true,
  override: { operationId: 'temporary', 'x-order': 7, 'x-nil': null },
  transform: op => {
    assert.equal(op.operationId, 'temporary')
    const { deprecated, ...rest } = op
    assert.equal(deprecated, true)
    assert.equal(rest.parameters[1].name, 'q')
    rest.parameters[1].description = 'Title filter'
    return { ...rest, operationId: 'findBook' }
  },
}))
const hidden = HttpApiEndpoint.post('hidden', '/add').annotateMerge(OpenApi.annotations({
  exclude: true, transform: () => assert.fail('excluded operation'),
}))
const group = HttpApiGroup.make('books').add(get, hidden).annotateMerge(OpenApi.annotations({
  title: 'Books',
  override: { name: 'Library', 'x-categories': ['fiction', { new: true }] },
  transform: tag => {
    assert.equal(tag.name, 'Library')
    return { ...tag, description: 'All titles' }
  },
}))
const api = HttpApi.make('library').add(group).annotateMerge(OpenApi.annotations({
  description: 'replaced',
  override: { info: { title: 'Books', version: '3' }, 'x-batch': true },
  transform: doc => {
    assert.equal(doc.paths['/books/{id}'].get.operationId, 'findBook')
    assert.deepEqual(doc.info, { title: 'Books', version: '3' })
    assert.deepEqual(Object.keys(doc.components.schemas).sort(), ['Book', 'BookError'])
    doc.components.pathItems = { Future: { summary: 'Future route' } }
    return { ...doc, info: { ...doc.info, summary: 'Public' } }
  },
}))
const expected = OpenApi.fromApi(api)
for (const annotations of [
  { override: { operationId: 'findBook' } },
  { transform: op => ({ ...op, operationId: 'findBook' }) },
]) {
  const write = HttpApiEndpoint.post('save', '/add').annotateMerge(OpenApi.annotations(annotations))
  assert.throws(() => OpenApi.fromApi(api.add(HttpApiGroup.make('other').add(write))),
    /Duplicate OpenAPI operationId: findBook/)
}
const success = Schema.Struct({ title: Schema.String }).annotate({
  identifier: 'Book', title: 'Volume', readOnly: true, writeOnly: 7, toCode: true,
  examples: [{ title: 'First' }], 'x-view': { limit: 3 }, privateNote: false,
})
const error = Schema.Struct({ reason: Schema.String }).annotate({ identifier: 'BookError' })
const events = []
const repeated = HttpApi.make('library').add(HttpApiGroup.make('books').add(
  ...['a', 'b'].map(key => HttpApiEndpoint.get(key, '/' + key + '/:id', {
    params: { id: Schema.String }, query: { q: Schema.optionalKey(Schema.String) }, success, error,
  }).annotateMerge(OpenApi.annotations(key === 'a' ? {
    identifier: 'books.b',
    override: { operationId: 'temporary' },
    transform: op => {
      events.push('operation')
      assert.equal(op.operationId, 'temporary')
      const ref = op.responses['200'].content['application/json'].schema.$ref
      assert.match(ref, /^#\/components\/schemas\/(Volume|Model)$/)
      return { ...op, operationId: 'chosen', 'x-selected': ref }
    },
  } : {
    override: { responses: { 204: { description: 'Empty' } } },
  })))
).annotateMerge(OpenApi.annotations({
  title: 'Library',
  transform: tag => {
    events.push('group')
    return { ...tag, description: 'All titles' }
  },
}))).annotate(HttpApi.AdditionalSchemas, [Schema.Boolean.annotate({ identifier: 'Raw' })])
  .annotate(OpenApi.Transform, doc => {
    events.push('document')
    assert.equal(doc.paths['/a/{id}'].get.operationId, 'chosen')
    return { ...doc, 'x-final': 'chosen' }
  })
const policies = [false, true].map(shared => {
  events.length = 0
  const calls = []
  const result = OpenApi.fromApi(repeated, {
    includeAnnotationKey: key => key === 'x-view' || key === 'toCode',
    referencePolicy: ({ identifier, occurrences }) => {
      if (identifier === undefined) return
      events.push(identifier)
      calls.push([identifier, occurrences])
      return shared ? 'Model' : identifier === 'Book' ? 'Volume' : undefined
    },
  })
  assert.deepEqual(calls, [['Book', 2], ['BookError', 2], ['Raw', 1]])
  assert.deepEqual(events, ['group', 'Book', 'BookError', 'Raw', 'operation', 'document'])
  return result
})
const toggle = Schema.Struct({ enabled: Schema.Boolean }).annotate({ description: 'Switch' })
const pair = Schema.Struct({ left: toggle, right: toggle }).annotate({ description: 'Pair' })
const refused = Schema.Struct({ reason: Schema.String }).annotate({ identifier: 'Refused', description: 'Invalid' })
const filter = Schema.Struct({
  range: Schema.Struct({ start: Schema.Int, stop: Schema.Int }),
  flags: Schema.Tuple([Schema.Boolean, Schema.Boolean]).annotate({ description: 'Flags' }),
  label: Schema.String.annotate({ format: 'slug', title: 'Label', description: 'A title' }),
}).annotate({ description: 'Selection' })
const list = HttpApiEndpoint.get('list', '/list', { query: { filter: Schema.optionalKey(filter) }, success: pair, error: refused })
const send = HttpApiEndpoint.post('send', '/send', { payload: pair, success: pair, error: refused })
  .annotateMerge(OpenApi.annotations({ identifier: 'postPair', summary: 'Save', deprecated: false, exclude: false }))
const imported = HttpApi.make('other').add(HttpApiGroup.make('g').add(list))
  .annotateMerge(OpenApi.annotations({ title: 'Imported', description: 'Group', deprecated: true, exclude: false }))
const catalog = HttpApi.make('api').addHttpApi(imported).add(
  HttpApiGroup.make('internal').add(send, HttpApiEndpoint.get('private', '/list')).annotate(OpenApi.Exclude, true),
  HttpApiGroup.make('hidden').add(HttpApiEndpoint.get('hidden', '/list')),
  HttpApiGroup.make('unused'),
).annotateMerge(OpenApi.annotations({ title: 'Catalog', version: '4', description: 'Root', exclude: true }))
const inlineCatalog = OpenApi.fromApi(catalog)
const selections = []
const options = {
  referencePolicy: ({ ast, identifier, occurrences }) => {
    const description = ast.annotations?.description
    if (description === 'Switch' || description === 'Pair') selections.push([description, occurrences])
    if (description === 'Selection') return 'Filter'
    return description === 'Switch' ? 'Switch' : identifier
  },
}
const edited = OpenApi.fromApi(catalog, options)
delete edited.paths
const sharedCatalog = OpenApi.fromApi(catalog, options)
assert.deepEqual(selections, [['Pair', 3], ['Switch', 2]])
assert.ok(sharedCatalog.paths['/list'])
const link = HttpApiClient.urlBuilder(catalog).g.list({ query: {
  filter: { range: { start: 5, stop: 10 }, flags: [true, false], label: 'a+b c' },
} })
const mark = Schema.Struct({
  enabled: Schema.Boolean.annotate({ default: false, writeOnly: false, examples: [false, true] }),
}).annotate({
  identifier: 'Mark', readOnly: true, examples: [{ enabled: true }],
  'x-hint': { schema: { type: 'null' } }, privateNote: true,
})
const packet = Schema.Struct({
  from: mark.annotateKey({ description: 'Source' }), destination: mark,
}).annotate({ identifier: 'Packet' })
const packetTypes = { payload: packet, success: packet, error: refused }
const access = HttpApiMiddleware.Service()('Access', { security: {
  session: HttpApiSecurity.annotateMerge(HttpApiSecurity.bearer, OpenApi.annotations({ format: 'JWT', description: 'Access' })),
} })
const packets = HttpApi.make('packets').add(HttpApiGroup.make('packets').add(
  HttpApiEndpoint.post('live', '/live', packetTypes).middleware(access),
  HttpApiEndpoint.post('submit', '/common', packetTypes),
  HttpApiEndpoint.make('QUERY')('lookup', '/common', packetTypes),
).annotate(OpenApi.Override, { schema: { type: 'null' } })).annotateMerge(OpenApi.annotations({
  title: 'Packets',
  transform: doc => {
    const shared = doc.paths['/common']
    doc.components.pathItems = { Shared: shared }
    doc.paths['/common'] = { $ref: '#/components/pathItems/Shared' }
    for (const [location, method, op] of [
      ['/live', 'post', doc.paths['/live'].post],
      ['Shared', 'post', shared.post],
      ['Shared', 'QUERY', shared['x-oai-additionalOperations'].QUERY],
    ]) {
      op['x-location'] = location
      op['x-method'] = method
    }
    return doc
  },
}))
const packetCalls = []
const packetSpec = OpenApi.fromApi(packets, {
  includeAnnotationKey: key => key.startsWith('x-'),
  referencePolicy: ({ identifier, occurrences }) => {
    if (identifier === undefined) return
    packetCalls.push([identifier, occurrences])
    return 'Shape_'
  },
})
assert.deepEqual(packetCalls, [['Packet', 6], ['Mark', 2], ['Refused', 3]])
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(args.includes('--miri') ? ['miri', '--test'] : ['test', '--sanitize']),
  '-I', 'libs/http_api', '-I', 'libs/http_client', '-I', 'libs/http_server', 'libs/http_api/tests/annotations.derp',
  '--filter', 'api_annotations',
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS api_annotations$/m)
assert.match(stdout, /^PASS api_annotations_references$/m)
assert.match(stdout, /^PASS api_annotations_recursion$/m)
assert.match(stdout, /^PASS api_annotations_staged_errors$/m)
const specs = stdout.split('\n').filter(line => line.startsWith('{"openapi"')).map(line => JSON.parse(line))
assert.match(stdout, /^PASS api_annotations_context$/m)
assert.match(stdout, /^PASS api_annotations_nested_query$/m)
assert.match(stdout, /^PASS api_annotations_aliases$/m)
assert.match(stdout, /^PASS api_annotations_definitions$/m)
assert.match(stdout, /^PASS api_annotations_additional$/m)
assert.equal(specs.length, 6)
assert.deepEqual(specs.find(spec => spec.info.title === 'Packets'), packetSpec)
assert.ok(stdout.split('\n').includes(link))
const catalogs = specs.filter(spec => spec.info.title === 'Catalog')
assert.deepEqual(catalogs.find(spec => !spec.components.schemas.Switch), inlineCatalog)
assert.deepEqual(catalogs.find(spec => spec.components.schemas.Switch), sharedCatalog)
assert.deepEqual(specs.find(spec => spec['x-batch']), expected)
for (const policy of policies) {
  const key = policy.components.schemas.Volume ? 'Volume' : 'Model'
  assert.deepEqual(specs.find(spec => spec.components.schemas[key]), policy)
}
console.log('PASS OpenAPI group, operation and document edits, final IDs, metadata filtering, component reference policies, nested queries, inherited exclusions and independent copies')
