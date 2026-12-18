import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiMiddleware, HttpApiSecurity, OpenApi } =
  await import(req.resolve('effect/http-api'))
const session = HttpApiMiddleware.Service()('Session',{security:{session:HttpApiSecurity.bearer}})
const tenant = HttpApiMiddleware.Service()('Tenant',{security:{
  basic:HttpApiSecurity.basic,tenant:HttpApiSecurity.apiKey({key:'X-Tenant'})
}})
assert.throws(()=>HttpApiMiddleware.Service()('Empty',{security:{}}),/must not be empty/)
const endpoint = HttpApiEndpoint.post('compute','/api/math').middleware(session)
const api = HttpApi.make('Test').add(HttpApiGroup.make('math').add(endpoint)).middleware(tenant).middleware(tenant)
const reference = OpenApi.fromApi(api)
const options = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
const log = execFileSync(process.env.DERP || 'bin/derp',[...options,'--filter','registered_security'],{
  encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))
})
assert(log.includes('PASS registered_security'))
const actual = JSON.parse(log.split('\n').find(line=>line.startsWith('{"openapi"')))
assert.deepEqual(actual.components.securitySchemes,reference.components.securitySchemes)
for (const path of Object.values(actual.paths)) {
  assert.deepEqual(path.post.security,reference.paths['/api/math'].post.security)
}
console.log('PASS registered authentication alternatives and OpenAPI requirements')
