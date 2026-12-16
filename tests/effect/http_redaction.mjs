import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Context, Schema } = await import(req.resolve('effect'))
const { Headers, UrlParams } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint } = await import(req.resolve('effect/http-api'))
const pattern = '/accounts/:account/items/:item'
const secret = Schema.RedactedFromValue(Schema.String)
const route = HttpApiEndpoint.get('lookup', pattern, {
  params: { account: secret, item: Schema.String },
  query: { email: secret, page: Schema.String },
  headers: { 'x-id': secret, 'x-limit': Schema.String }
}).annotate(HttpApi.RedactedNames, {headers:['x-name', /^x-team$/i]})
const group = HttpApiGroup.make('items').add(route).annotate(HttpApi.RedactedNames, {query:['NESTED']})
const api = HttpApi.make('Accounts').add(group).annotate(HttpApi.RedactedNames,{params:['item']})
const rules = HttpApi.getEndpointRedactedNames(api,group,route)
const params = HttpApi.getEndpointRedactedParams(api,group,route)
assert.deepEqual(params, {names:['item','account'],all:false})
const path = pattern.replace(/:(\w+)/g, (_, key) => params.names.includes(key) ? 'REDACTED' : 'visible')
const headers = [...Context.get(Context.empty(), Headers.CurrentRedactedNames), ...rules.headers]
const query = [...Context.get(Context.empty(), UrlParams.CurrentRedactedNames), ...rules.query, 'workspace']
const fields = [['X-Id',55],['X-Limit',66],['X-Name','north'],['Authorization','Bearer demo'],['X-Mode','fast'],['X-Team','blue']]
const expected = [true,false].flatMap(auth => [
  pattern, UrlParams.redactUrl(path+'?nested%5Bpin%5D=33&email=44&page=77&sig=88'+(auth?'&workspace=private':''),query),
  ...fields.map(([name,value]) => name+': '+(Headers.isRedactedName(name,headers)?'REDACTED':value))
])
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_request_redaction'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
assert.match(stdout,/^PASS http_request_redaction$/m)
assert.deepEqual(stdout.split(/\r?\n/).filter(s=>s && !/^PASS |^\d+ passed/.test(s)),expected)
console.log('PASS HTTP diagnostic redaction and unmodified requests')
