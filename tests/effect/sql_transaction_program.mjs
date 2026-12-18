// No SQL connection, wire protocol or mock transaction scheduler.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Exit, Cause, Tracer } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const event = name => Effect.sync(() => {expected.push(name)})
await Effect.runPromise(Effect.gen(function* () {
  const bus = yield* Reactivity.Reactivity
  const transactionService = SqlClient.TransactionConnection(897)
  const sql = yield* SqlClient.make({
    driver: 'tickets', acquirer: Effect.die('unexpected checkout'),
    compiler: Statement.makeCompilerSqlite(), transactionService, spanAttributes:[]
  })
  for(let mode=0; mode<10; mode++) {
    let changed = 0, discarded = 0
    const remove = bus.registerUnsafe(['ledger:1'],()=>changed++)
    const removeDiscarded = bus.registerUnsafe(['discarded'],()=>discarded++)
    const ticket = {mode}
    const control = (connection,name,error) => Effect.gen(function* () {
      assert.equal(connection,ticket)
      yield* event(name)
      if(error) return yield* Effect.fail(error)
    })
    const run = SqlClient.makeWithTransaction({
      transactionService, spanAttributes:[],
      acquireConnection: restore => Effect.gen(function* () {
        yield* restore(event('acquire'))
        if(mode===5) return yield* Effect.fail('empty')
        yield* Effect.addFinalizer(exit => Effect.gen(function* () {
          yield* event(Exit.isSuccess(exit) ? 'close+' : 'close-')
          if(mode===7||mode===8) return yield* Effect.die('release')
        }))
        return ticket
      }),
      begin: (t,start) => control(t,start ?? 'begin'),
      commit: t => control(t,'commit',mode===2||mode===3 ? 'duplicate':undefined),
      onCommitFailure: t => control(t,'recover',mode===3 ? 'aborted':undefined),
      rollback: t => control(t,'rollback',mode===6||mode===8 ? 'invalid':undefined),
      savepoint: (t,id) => control(t,'save'+id),
      rollbackSavepoint: (t,id) => control(t,'undo'+id),
      releaseSavepoint: mode===4 ? undefined : (t,id) => control(t,'release'+id,mode===9 && id===1 ? 'invalid' : undefined)
    })
    const spans = []
    const base = yield* Effect.tracer
    const tracer = Tracer.make({...base,span(options) {
      const span = base.span(options)
      spans.push(span)
      return span
    }})
    const task = run(Effect.gen(function* () {
      assert.deepEqual(yield* transactionService,[ticket,0])
      yield* sql.afterCommit(event('callback1'))
      yield* Effect.exit(Reactivity.mutation(Effect.fail('no change'),['ledger:1']))
      if (![0,4,9].includes(mode)) yield* Reactivity.invalidate(['ledger:1'])
      if(mode===1||mode===6||mode===8) return yield* Effect.fail('missing')
      if(mode===0||mode===4||mode===9) {
        const saved = yield* Effect.exit(run(Effect.gen(function* () {
          assert.deepEqual(yield* transactionService,[ticket,1])
          yield* sql.afterCommit(event('callback2'))
          assert.equal(yield* Reactivity.mutation(Effect.succeed(42),['ledger:1']),42)
          assert.equal(changed,0)
          const child = yield* Effect.exit(run(Effect.gen(function* () {
            assert.deepEqual(yield* transactionService,[ticket,2])
            yield* Reactivity.invalidate(['discarded'])
            yield* sql.afterCommit(event('discarded'))
            return yield* Effect.fail('invalid')
          })))
          assert.ok(Exit.isFailure(child))
        })))
        assert.equal(Exit.isSuccess(saved),mode!==9)
        if(mode===9) assert.ok(Cause.hasDies(saved.cause))
        yield* sql.afterCommit(event('callback3'))
      }
      return 'result'
    }))
    const configured = mode===0 ? Effect.provideService(task,SqlClient.BeginTransaction,'custom') : task
    const exit = yield* Effect.exit(configured.pipe(Effect.withTracer(tracer),Effect.provideService(Statement.SpanPropagationEnabled,true)))
    for (const span of spans) {
      const parent = spans.indexOf(span.parent.value) + 1
      const op = span.kind === 'client' ? '/' + span.attributes.get('db.operation.name')
        : span.attributes.has('db.client.connection.wait_time_ms') ? '/wait' : ''
      expected.push(span.name + '/' + parent + '/' + (Exit.isFailure(span.status.exit) ? 'failed' : 'ok') + op)
    }
    assert.equal(Exit.isSuccess(exit),mode===0||mode===4||mode===9)
    if(mode===3) assert.deepEqual(exit.cause.reasons.map(r=>r._tag),['Die','Die'])
    if(mode===6) assert.deepEqual(exit.cause.reasons.map(r=>[r._tag,r.defect]),[['Die','missing'],['Die','invalid']])
    if(mode===8) assert.deepEqual(exit.cause.reasons.map(r=>[r._tag,r.defect]),[['Die','missing'],['Die','invalid'],['Die','release']])
    if(mode===7) assert.ok(Cause.hasDies(exit.cause))
    remove()
    removeDiscarded()
    assert.equal(discarded,0)
    assert.equal(changed,Number([0,4,7].includes(mode)))
    expected.push(changed ? 'changed' : 'quiet')
  }
}).pipe(Effect.provide(Reactivity.layer)))
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql/tests/transactions.derp','-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_transaction_program'],{encoding:'utf8'})
assert.equal(child.status,0,child.stdout+child.stderr)
assert.match(child.stdout,/^PASS sql_transaction_program$/m)
assert.deepEqual(child.stdout.split(/\r?\n/).filter(s=>s && !s.startsWith('PASS ') && !s.includes(' passed,')),expected)
console.log('PASS',expected.length,'generic transaction events')
