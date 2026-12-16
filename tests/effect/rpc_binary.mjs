import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { Effect:E,Layer:L,Context:C }=await import(req.resolve('effect'))
const { RpcSerialization:R }=await import(req.resolve('effect/rpc'))
const service=options=>E.runSync(E.scoped(E.map(L.build(R.layerSchemaBinary(options)),ctx=>C.get(ctx,R.RpcSerialization))))
const codec=service()
assert.equal(codec.contentType,'application/vnd.effect.rpc+schema-binary')
assert.equal(codec.includesFraming,true)
const parser=codec.makeUnsafe()
const bytes=Uint8Array.of(0,255,1)
const request={_tag:'Request',id:'1',tag:'x',payload:bytes,headers:[]}
const messages=[
  {_tag:'Ping'},{_tag:'Pong'},{_tag:'Eof'},{_tag:'Ack',requestId:'1'},{_tag:'Interrupt',requestId:2},
  {_tag:'Defect',defect:bytes},{_tag:'Chunk',requestId:'4',values:bytes},{_tag:'Exit',requestId:3,exit:bytes},
  request,{...request,id:1,isNotification:true,discard:true,headers:[['a','b'],['cd','ef']],traceId:'t',spanId:'s',sampled:true},
  {...request,id:3.14,sampled:false},{_tag:'Ack',requestId:-10},{_tag:'Ack',requestId:9007199254740991},
  {_tag:'Chunk',requestId:'',values:new Uint8Array(220).fill(42)}
]
const expected=parser.encode(messages)
const out=execFileSync(process.env.DERP||'bin/derp',process.argv.includes('--miri')?
  ['miri','--test','tests/pass/rpc_binary.derp']:['test','tests/pass/rpc_binary.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(out,/^PASS rpc_binary_recovery$/m)
const actual=Uint8Array.from(Buffer.from(out.split('\n').find(line=>/^[a-f\d]{128,}$/.test(line)),'hex'))
assert.deepEqual(actual,expected)
const decoded=[]
for(const byte of actual) decoded.push(...parser.decode(Uint8Array.of(byte)))
assert.deepEqual(decoded,messages)
const corrupted=actual.slice()
corrupted[3]^=1
assert.throws(()=>codec.makeUnsafe().decode(corrupted))
assert.throws(()=>service({maxFrameSize:9}).makeUnsafe().decode(actual))
console.log('PASS SchemaBinary RPC envelope',messages.length,'frames',actual.length,'bytes')
