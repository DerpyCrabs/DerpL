import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema:S } = await import(req.resolve('effect'))
const { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware:M, HttpApiError }=await import(req.resolve('effect/http-api'))
const { HttpServerResponse:Response }=await import(req.resolve('effect/http'))
class MapSchema extends M.Service()('MapSchema') {}
const endpoint=HttpApiEndpoint.post('check','/check',{payload:S.Struct({x:S.Int})})
const group=HttpApiGroup.make('edits').add(endpoint)
const mapped = M.layerSchemaErrorTransform(MapSchema,(error,op)=>{
  assert.equal(op.endpoint.identifier,'check')
  assert.equal(op.group.identifier,'edits')
  return E.succeed(Response.text(error.kind,{status:error.kind==='Payload'?422:503}))
})
const trace=await E.runPromise(E.gen(function*(){
  const transform=yield* MapSchema
  const lines=[]
  for(const kind of ['Payload','Body']) {
    const bad=HttpApiError.HttpApiSchemaError.wrap(kind,S.decodeUnknownEffect(S.String)(42))
    const result=yield* transform(bad,{endpoint,group})
    assert.equal(result.status,kind==='Payload'?422:503)
    lines.push(new TextDecoder().decode(result.body.body))
  }
  assert.equal(yield* transform(E.succeed('ok'),{endpoint,group}),'ok')
  assert.equal(yield* E.flip(transform(E.fail('domain'),{endpoint,group})),'domain')
  return lines
}).pipe(E.provide(mapped)))
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const result=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','schema_transforms'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.deepEqual(result.split('\n').slice(0,2),trace)
assert.ok(result.includes('PASS schema_transforms'))
console.log('PASS schema errors, context, fallback, ordinary success and failure',trace)
