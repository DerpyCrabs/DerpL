import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema:S, Layer, Context } = await import(req.resolve('effect'))
const { RpcSerialization:R } = await import(req.resolve('effect/rpc'))
const service = fingerprintPayloads => E.runSync(E.scoped(E.map(
  Layer.build(R.layerSchemaBinary({fingerprintPayloads})),context => Context.get(context,R.RpcSerialization))))
const format = service(true)
const payload = S.Struct({args:S.Tuple([S.Boolean,S.Int]),name:S.String,ratio:S.Number,extra:S.optionalKey(S.Int)})
const value = {args:[true,-7],name:'cat',ratio:-1.25}
const expected = []
for (const [schema,input] of [[payload,{...value,extra:5}],[payload,value],[S.Int,-43]]) {
  const codec = format.codecFor(schema)
  const data = S.encodeSync(codec)(input)
  assert.deepEqual(S.decodeUnknownSync(codec)(data),input)
  assert.throws(() => S.decodeUnknownSync(service(false).codecFor(schema))(data))
  assert.throws(() => S.decodeUnknownSync(format.codecFor(S.Boolean))(data))
  expected.push(Buffer.from(data).toString('hex'))
  data[2] ^= 1
  assert.throws(() => S.decodeUnknownSync(codec)(data))
}
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_formats.derp','--filter','rpc_fingerprint_'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:90000 }).split('\n')
assert.ok(lines.includes('PASS rpc_fingerprint_payloads'),lines.join('\n'))
assert.deepEqual(lines.filter(line => /^[a-f0-9]{12,}$/.test(line)),expected)
console.log('PASS RPC binary positional layout and payload fingerprints',expected)
