import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Stream:S, Exit } = await import(req.resolve('effect'))
async function collect(stream, show) {
  let trace=""
  const exit = await E.runPromiseExit(S.runForEach(S.chunks(stream),chunk=>
    E.sync(()=>{trace+=show(chunk)})))
  return trace+(Exit.isFailure(exit)?"!/":"/")
}
let counts="", prefixes=""
for (const size of [2.9,0,Infinity,NaN]) {
  counts+=await collect(S.range(.5,4.5,size),chunk=>chunk.map(x=>2*x).join("")+",")
}
for (const take of [2.9,NaN,-1,Infinity]) {
  counts+=await collect(S.take(S.drop(S.range(1,7,3),2.7),take),chunk=>chunk.join("")+",")
}
counts+=await collect(S.range(1,5000),chunk=>chunk.length+"/")
counts=counts.slice(0,-1)
for (const interrupt of [false,true]) {
  for (const [select,until,excludeLast] of [[S.takeWhileEffect,false],[S.takeUntilEffect,true,false],
   [S.takeUntilEffect,true,true],[S.dropWhileEffect,false],[S.dropUntilEffect,true]]) {
    const source=S.fromArrays([1,2,3],[4,5,6],[7,8,9])
    const check = (v,i)=>{assert.equal(v,i+1);return interrupt&&v===5 ? E.interrupt : E.succeed(until?v===5:v<5)}
    const selected = excludeLast===undefined ? select(source,check) : select(source,check,{excludeLast})
    prefixes+=await collect(selected,chunk=>chunk.join("")+",")
  }
}
console.log("numeric chunks and boundaries",counts,prefixes)
const env = { ...process.env, DERP_COUNTS:counts, DERP_PREFIXES:prefixes }
const native = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/stream_numeric.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ['stream_numeric','stream_chunk_boundaries']) {
  assert.match(native.stdout + native.stderr,new RegExp('^PASS '+name+'$','m'))
}
