import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiBuilder }=await import(req.resolve('effect/http-api'))
const { HttpServer,HttpRouter }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E,Layer }=await import(req.resolve('effect'))
const routes=['stop','finish']
const api=HttpApi.make('Test').add(HttpApiGroup.make('math').add(...routes.map(name=>HttpApiEndpoint.post(name,'/'+name,{
  payload:S.Struct({x:S.Number}),success:S.Struct({n:S.Number})}))))
const events=[]
let started
const run=()=>E.gen(function*(){
  started()
  yield* E.sleep('100 millis')
  events.push('completed')
  return {n:1}
}).pipe(E.onInterrupt(()=>E.sync(()=>events.push('interrupted'))))
const handlers=HttpApiBuilder.group(api,'math',g=>{
  const result=g.handleAll({stop:run,finish:{handler:run,options:{uninterruptible:true}}})
  assert.deepEqual([...result.handlers.values()].map(item=>item.uninterruptible),[false,true])
  assert.throws(()=>result.handle('stop',run),/already registered/)
  return result
})
const app=HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
try {
  for(const name of routes) {
    const controller=new AbortController()
    const active=new Promise(resolve=>{started=resolve})
    const response=app.handler(new Request('http://localhost/'+name,{method:'POST',
      headers:{'Content-Type':'application/json'},body:'{"x":1}',signal:controller.signal}))
    await active
    controller.abort()
    await response
  }
  assert.deepEqual(events,['interrupted','completed'])
} finally { await app.dispose() }
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_handler_set'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_handler_set'))
assert.deepEqual(log.filter(x=>events.includes(x)),events)
console.log('PASS batch registration, duplicate rejection and interruption', events)
