import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { RpcSerialization } = await import(req.resolve('effect/rpc'))
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'test', 'tests/pass/rpc_json.derp', '--filter', 'json_rpc_', '--sanitize'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
const lines = output.trim().split('\n')
const options = { strict: { strict: true }, extended: {}, disabled: { controlMessages: false } }
let codec, count = 0
for (let i = 0; i < lines.length; i++) {
  const cmd = lines[i]
  if (Object.hasOwn(options, cmd)) codec = RpcSerialization.jsonRpc(options[cmd]).makeUnsafe()
  if (cmd !== 'send' && cmd !== 'receive') continue
  const data = lines[++i], got = JSON.parse(lines[++i])
  const expected = cmd === 'send' ? JSON.parse(codec.encode(JSON.parse(data)) ?? 'null') : codec.decode(data)
  assert.deepEqual(got, expected, data)
  count++
}
assert.equal(count, 35)
assert.match(output, /^PASS json_rpc_limits$/m)
console.log('PASS JSON-RPC strict, extended, disabled controls and interleaved batches', count)
const start=lines.indexOf('application/json')
assert.ok(lines.includes('PASS json_rpc_serialization'))
const end=lines.findIndex((line,i)=>i>start && line.startsWith('PASS '))
assert.ok(start>0 && end>start)
const trace=[]
for(const framed of [false,true]){
  const json=framed?RpcSerialization.ndjson:RpcSerialization.json
  const p=json.makeUnsafe(), data=[{x:1},null,[],true]
  const bytes=p.encode(data)
  assert.deepEqual(p.decode(bytes),data)
  trace.push(json.contentType,bytes)
  if(!framed) trace.push(...data.map(x=>JSON.stringify(x)))
  const rpc=(framed?RpcSerialization.ndJsonRpc:RpcSerialization.jsonRpc)({strict:true})
  const rejected=[]
  const parser=rpc.makeUnsafe({onDecodeError:e=>rejected.push(e)})
  const batch=parser.decode('[{"id":1,"method":"A"},null,{"id":2,"method":"B"}]\n')
  assert.equal(rejected.length,1)
  assert.equal(batch.length,2)
  const success=(requestId,value)=>({_tag:'Exit',requestId,exit:{_tag:'Success',value}})
  trace.push(rpc.contentType,parser.encode([success(2,42),{_tag:'Pong'},success(1,11),success(3,0)]))
}
assert.equal(lines.slice(start,end).join('\n'),trace.join('\n'))
console.log('PASS JSON and JSON-RPC whole and line framing, mixed and suppressed frames')
