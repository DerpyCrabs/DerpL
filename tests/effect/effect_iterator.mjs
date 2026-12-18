import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Cause, Exit, Context } = await import(req.resolve('effect'))
const effect = E.sync(()=>10)
assert.equal(E.satisfiesSuccessType()(effect),effect)
assert.equal(E.satisfiesErrorType()(effect),effect)
const it = effect[Symbol.iterator]()
const first = it.next(77)
assert(!first.done && first.value===effect)
for (const n of [E.runSync(first.value),21,undefined]) {
  const next=it.next(n)
  assert(next.done && next.value===n)
}
let calls = 0
const reference = Context.Reference('level',{defaultValue:()=>{ calls++; return 17 }})
const service = Context.Service('port')
for (const key of [reference,service]) {
  assert(E.isEffect(key))
  const iterator = key[Symbol.iterator]()
  const entry = iterator.next(7)
  assert(!entry.done && entry.value===key)
  const value = E.runSync(E.provideService(entry.value,key,42))
  assert.equal(value,42)
  const resumed = iterator.next(value)
  assert(resumed.done && resumed.value===42)
}
assert.equal(calls,0)
assert.equal(E.runSync(reference),17)
assert.equal(E.runSync(reference),17)
assert.equal(calls,1)
const missing = E.runSyncExit(service).cause.reasons[0].defect
assert.equal(missing.key,'port')
assert.equal(missing["~effect/Context/ServiceNotFoundError"],"~effect/Context/ServiceNotFoundError")
const tags = []
for(const name of ['NoSuchElementError','TimeoutError','IllegalArgumentError','ExceededCapacityError','AsyncFiberError','UnknownError']) {
  const error=new Cause[name](1)
  assert(E.isEffect(error))
  assert.equal(error[Symbol.iterator]().next().value,error)
  const result=E.runSyncExit(E.gen(function*(){ yield* error }))
  assert(Exit.isFailure(result) && result.cause.reasons[0].error===error)
  tags.push(error[Cause[name+'TypeId']])
}
tags.push(Cause.Done(7)[Cause.DoneTypeId])
const path='tests/pass/effect_iterator.derp'
const args=process.argv.includes('--miri')?['miri','--test',path]:['test',path,'--sanitize']
const test=spawnSync(process.env.DERP||'bin/derp',args,{encoding:'utf8'})
process.stdout.write(test.stdout)
process.stderr.write(test.stderr)
assert.equal(test.status,0)
assert(test.stdout.split('\n').includes(tags.join(',')))
assert.match(test.stdout,/4 passed, 0 failed/)
