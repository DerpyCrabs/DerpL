import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Metric:M, Context, Layer } = await import(req.resolve('effect'))
const { PrometheusMetrics:P } = await import(req.resolve('effect/observability'))
const { HttpRouter,HttpServer } = await import(req.resolve('effect/http'))
const registry = new Map()
const context = Context.make(M.MetricRegistry,registry)
const options = {path:'/internal/stats',prefix:'::1..app-',metricNameMapper:name=>name==='alias'?'9:jobs!':name}
const expected = await E.runPromise(E.provideService(E.gen(function*(){
  assert.equal(yield* P.format(),'')
  const description='jobs "ok"\\x\nnext'
  const counter=attributes=>M.counter('9:jobs!',{description,attributes})
  yield* M.update(counter({unit:'tasks','9.tag:':'a\n"b\\c',time_unit:'ns',region:'w'}),5)
  const histogram=M.histogram('dist',{boundaries:[1,2.5]})
  for(const n of [0.5,1.5,2.5,4])yield* M.update(histogram,n)
  yield* M.update(M.gauge('temp'),-42)
  yield* M.update(M.counter('alias'),17)
  yield* M.update(M.frequency('errors/status',{preregisteredWords:['none']}),'bad\n"')
  const summary=name=>M.summary(name,{maxAge:'1 minute',maxSize:10,quantiles:[0.5,1]})
  const query=summary('query')
  for(const n of [2,3,4])yield* M.update(query,n)
  yield* M.value(summary('empty'))
  yield* M.update(counter({unit:'tasks'}),11)
  return [yield* P.format(),yield* P.format(options)]
}),M.MetricRegistry,registry))
const direct=P.formatUnsafe(context,options)
assert.equal(expected[1],direct)
const app=HttpRouter.toWebHandler(Layer.merge(P.layerHttp(),P.layerHttp(options)).pipe(Layer.provide(HttpServer.layerServices)),{disableLogger:true})
const reports=[]
try {
  for(const path of ['/metrics','/internal/stats','/skip']){
    const response=await app.handler(new Request('http://localhost'+path),context)
    if(path==='/skip'){assert.equal(response.status,404);continue}
    assert.equal(response.status,200)
    const text=await response.text()
    assert.equal(text,expected[reports.length])
    reports.push(response.headers.get('content-type')+'\n'+text)
  }
} finally { await app.dispose() }
const args=process.argv.includes('--miri')?['miri','--test','libs/otlp_proxy']:['test','libs/otlp_proxy','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','prometheus_metrics'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.ok(log.includes('PASS prometheus_metrics'))
const lines=log.split('\n--end--\n')
for(const [i,body] of [direct,...reports].entries())assert.equal(lines[i],body)
console.log('PASS Prometheus snapshot and two HTTP routes, metric families, mapping, escaping and distributions')
