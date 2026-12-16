import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Scope }=await import(req.resolve('effect'))
const expected=[]
for(let mode=0;mode<4;mode++){
  let trace=''
  const result=await E.runPromiseExit(E.scoped(E.gen(function*(){
    const scope=yield* E.scope
    const release=name=>exit=>E.gen(function*(){
      trace+=name+(exit._tag==='Success'?'+':'-')
      if(mode>=2 && name!=='b') yield* E.die(name==='c'?9:8)
    })
    yield* Scope.addFinalizerExit(scope,release('a'))
    yield* E.addFinalizer(release('b'))
    yield* E.acquireRelease(E.succeed('c'),(name,exit)=>release(name)(exit))
    if(mode%2===1) return yield* E.fail(7)
    return 'done'
  })))
  if(result._tag==='Failure')for(const r of result.cause.reasons){
    trace+=r._tag==='Fail'?'F'+r.error:'D'+(r.defect===7?107:r.defect)
  }
  expected.push(trace)
}
const disposed=[]
const failure=await E.runPromiseExit(E.scoped(E.gen(function*(){
  for(const id of [1,2]){
    yield* E.acquireDisposable(E.succeed({[Symbol.dispose]:()=>disposed.push(id)}))
  }
  return yield* E.fail(4)
})))
assert.equal(failure._tag,'Failure')
let interrupted=false
await E.runPromiseExit(E.scoped(E.gen(function*(){
  yield* E.addFinalizer(exit=>E.sync(()=>{interrupted=exit._tag==='Failure' && exit.cause.reasons[0]._tag==='Interrupt'}))
  yield* E.interrupt
})))
assert.ok(interrupted)
const args=process.argv.includes('--miri')?['miri','--test','tests/pass/resource_scope.derp']:['test','tests/pass/resource_scope.derp','--sanitize']
const output=execFileSync(process.env.DERP||'bin/derp',args,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.deepEqual(output.split('\n').filter(l=>/^c[+-]/.test(l)),expected)
assert.match(output,/^PASS resource_scope$/m)
assert.match(output,/^PASS resource_disposable$/m)
assert.match(output,/^PASS resource_interrupt$/m)
assert.ok(output.split('\n').includes(disposed.join('')))
assert.match(output,/^interrupt$/m)
console.log('PASS lexical resource scope',expected)
