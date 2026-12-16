import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Schema } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiSchema, HttpApiClient, HttpApiEndpoint } = await import(req.resolve('effect/http-api'))
const next = HttpApiEndpoint.post('next','/next',{payload:Schema.Struct({x:Schema.Int})})
const math = HttpApiGroup.make('math').add(next).prefix('/ops/').prefix('/v1/')
const store = HttpApiEndpoint.post('store','/store/:id',{
  params:{id:Schema.Int},query:{rev:Schema.Int},headers:{'x-mode':Schema.Int},
  payload:Schema.Struct({count:Schema.Int}),
  success:HttpApiSchema.WithHeaders(Schema.Struct({accepted:Schema.Boolean}),{'x-version':Schema.String})
    .pipe(HttpApiSchema.status(201)),error:HttpApiSchema.Empty(404)
})
const read = HttpApiEndpoint.get('book','/books/:id',{params:{id:Schema.String},query:{q:Schema.optional(Schema.String)}})
const publication = HttpApiEndpoint.get('publication','/publication',{
  success:[Schema.Struct({title:Schema.String}),HttpApiSchema.Empty(201),HttpApiSchema.Empty(202),HttpApiSchema.NoContent]
})
const api = HttpApi.make('Api').add(math).add(HttpApiGroup.make('records',{topLevel:true}).add(store,read,publication))
const success = route => HttpApiEndpoint.getSuccessSchemas(route).map(HttpApiSchema.getStatusSuccessSchema)
assert.deepEqual(success(store),[201])
assert.deepEqual(success(publication),[200,201,202,204])
assert.deepEqual(HttpApiEndpoint.getErrorSchemas(store).map(HttpApiSchema.getStatusErrorSchema),[404])
assert.equal(HttpApiEndpoint.getPayloadSchemas(store).length,1)
assert.equal(HttpApiEndpoint.getPayloadSchemas(publication).length,0)
const expected = [
  HttpApiClient.urlBuilder(api,{baseUrl:'https://example.test/api/'}).math.next(),
  HttpApiClient.urlBuilder(api).store({params:{id:2},query:{rev:5}}),
  HttpApiClient.urlBuilder(api,{baseUrl:'https://example.test'}).book({params:{id:'book A/!*()'},query:{q:'one two+~*'}})
]
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_client_contracts'
], {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS http_client_contracts$/m)
assert.deepEqual(stdout.split('\n').filter(line => /^(?:https:|\/)/.test(line)),expected)
console.log('PASS registry, codec metadata and generated links',expected)
