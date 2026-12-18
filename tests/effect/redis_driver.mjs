import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exchangeRedis } from './redis.mjs'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Queue, Scope, Exit, Deferred, Fiber } = await import(req.resolve('effect'))
const { Redis:R } = await import(req.resolve('effect/persistence'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules,'../redis-driver.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Effect, Scope } from "effect"
  import { Redis as R } from "effect/persistence"
  declare const driver: Parameters<typeof R.make>[0]
  type RecordReply = { ok: boolean, score: number }
  const action = Effect.gen(function* () {
    const service = yield* R.make(driver)
    const conn: R.Connection = yield* service.reserve
    const a: RecordReply = yield* service.send<RecordReply>("RECORD", "key")
    const b: RecordReply = yield* conn.send<RecordReply>("RECORD", "key")
    // @ts-expect-error command arguments are strings
    conn.send("BAD", 1)
    return a.score + b.score
  })
  const checked: Effect.Effect<number, R.RedisError, Scope.Scope> = action
  const cause: unknown = new R.RedisError({ cause: { ok:false, score:41 } }).cause
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const expected = await E.runPromise(E.gen(function* () {
  const scope = yield* Scope.make()
  const started = yield* Deferred.make()
  const stop = yield* Deferred.make()
  let connects = 0, closes = 0, loads = 0, listeners = 0
  const problem = { ok:false,score:41 }
  const fail = cause => E.fail(new R.RedisError({ cause }))
  const send = id => (op,...args) => E.gen(function* () {
    switch (op) {
      case 'RECORD':
        assert.deepEqual(args,['a\r\nb'])
        return { ok:true,score:id ? 9 : 7 }
      case 'SCRIPT':
        assert.equal(id,0)
        assert.deepEqual(args,['LOAD','return ARGV[1]'])
        return ++loads === 1 ? 'old' : 'new'
      case 'EVALSHA':
        assert.equal(id,1)
        if (args[2] === '14') return yield* fail({reason:'NOSCRIPT'})
        assert.deepEqual(args.slice(1),['0','13'])
        if (args[0] === 'old') return yield* fail('proxy: NOSCRIPT missing')
        assert.equal(args[0],'new')
        return 13
      case 'BAD': return yield* fail(problem)
      case 'BLOCK':
        assert.equal(id,2)
        yield* Deferred.succeed(started,undefined)
        return yield* Deferred.await(stop)
      default: assert.fail(op)
    }
  })
  const redis = yield* Scope.provide(scope)(R.make({
    send:send(0),pool:{maxConnections:1},
    connect:E.sync(() => {
      const id = ++connects
      return {send:send(id),close:E.gen(function* () {
        closes++
        if (id === 2) yield* Deferred.fail(stop,new R.RedisError({cause:'closed'}))
      })}
    }),
    subscribe:(channel,emit) => E.gen(function* () {
      if (channel !== 'events') return yield* fail(problem)
      yield* E.addFinalizer(() => E.sync(() => { listeners++ }))
      return E.gen(function* () { emit({channel,message:'one'}); return yield* fail(problem) })
    })
  }))
  const trace = [(yield* redis.send('RECORD','a\r\nb')).score]
  yield* E.scoped(E.gen(function* () {
    const conn = yield* redis.reserve
    trace.push((yield* conn.send('RECORD','a\r\nb')).score)
    const op = R.script(n => [n],{lua:'return ARGV[1]',numberOfKeys:0})
    trace.push(yield* conn.eval(op)(13))
    assert.deepEqual((yield* E.flip(conn.eval(op)(14))).cause,{reason:'NOSCRIPT'})
    const error = yield* E.flip(conn.send('BAD'))
    assert.equal(error._tag,'RedisError')
    assert.equal(error.cause,problem)
    trace.push(JSON.stringify(error.cause))
  }))
  for (const name of ['events','rejected']) yield* E.scoped(E.gen(function* () {
    const queue = yield* redis.subscribe(name)
    if (name === 'events') {
      const {channel,message} = yield* Queue.take(queue)
      trace.push(channel+'='+message)
    }
    assert.equal((yield* E.flip(Queue.take(queue))).cause,problem)
  }))
  const waiting = yield* E.forkChild(E.scoped(E.gen(function* () {
    const conn = yield* redis.reserve
    return yield* E.flip(conn.send('BLOCK'))
  })))
  yield* Deferred.await(started)
  yield* Scope.close(scope,Exit.void)
  assert.equal((yield* Fiber.join(waiting)).cause,'closed')
  yield* Scope.close(scope,Exit.void)
  assert.deepEqual([connects,listeners,loads,closes],[2,1,2,2])
  return [...trace,loads,closes].join('/')
}).pipe(E.timeout('5 seconds')))

await exchangeRedis('redis_driver',(Effect,redis,command,before) => Effect.gen(function* () {
  if (!before) return
  const lua = "return {{17,false,{'x',''}},{},'end'}"
  const nested = [[17,null,['x','']],[],'end']
  assert.deepEqual(yield* redis.send('EVAL',lua,'0'),nested)
  const conn = yield* redis.reserve
  assert.deepEqual(yield* conn.send('EVAL',lua,'0'),nested)
}),async port => {
  const paths = ['persistence','sql','postgres','sqlite'].flatMap(lib => ['-I','libs/'+lib])
  const output = execFileSync(process.env.DERP || 'bin/derp',
    ['miri','--test',...paths,'libs/persistence/tests/redis_driver.derp','--filter','redis_driver'],
    { cwd:root,encoding:'utf8',timeout:90000,env:{...process.env,DERP_EFFECT_REDIS_PORT:port} })
  for (const line of [expected,'ERR denied']) assert.ok(output.split('\n').includes(line),output+' expected '+line)
  return output
})
