import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Fiber:F, Cause:C, TxQueue:Q, TxRef:R, TxChunk:H, Chunk, Exit, Option } = await import(req.resolve('effect'))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_TX_' + key] = value
}
const run = f => E.runSync(E.gen(f))
const composite = C.fromReasons([C.makeFailReason('x'),C.makeDieReason(9),C.makeInterruptReason(12),C.makeFailReason('x')])
const trace = exit => {
  assert(Exit.isFailure(exit))
  return exit.cause.reasons.map(reason => {
    switch (reason._tag) {
      case 'Fail': return C.isDone(reason.error) ? '.' : reason.error
      case 'Die': return reason.defect
      case 'Interrupt': return reason.fiberId
    }
  }).join('')
}

compare('COMPOSITE',run(function* () {
  const q = yield* Q.bounded(2)
  const rollback = yield* E.exit(E.tx(E.gen(function* () {
    yield* Q.offer(q,'!')
    yield* Q.failCause(q,composite)
    return yield* E.fail(1)
  })))
  assert(Exit.isFailure(rollback))
  assert(yield* Q.isOpen(q))
  assert(yield* Q.isEmpty(q))
  yield* Q.offerAll(q,['a','b'])
  assert(yield* Q.failCause(q,composite))
  assert(yield* Q.isClosing(q))
  assert.equal(yield* Q.interrupt(q),false)
  let result = yield* Q.take(q)
  result += yield* Q.take(q)
  yield* Q.awaitCompletion(q)
  assert(yield* Q.isDone(q))
  assert(Option.isNone(yield* Q.poll(q)))
  for (let i=0; i<2; i++) result += trace(yield* E.exit(Q.take(q)))
  assert.equal(trace(yield* E.exit(Q.clear(q))), 'x912x')
  return result
}),'abx912xx912x')

compare('SHUTDOWN',run(function* () {
  const normal = yield* Q.dropping(2)
  const immediate = yield* Q.dropping(2)
  const failure = yield* Q.sliding(2)
  yield* Q.offer(normal,'A')
  yield* Q.offer(immediate,'B')
  yield* Q.offer(failure,'C')
  assert(yield* Q.end(normal))
  assert.equal(yield* Q.shutdown(normal),false)
  assert(yield* Q.shutdown(immediate))
  assert(yield* Q.fail(failure,'!'))
  const status = yield* E.exit(Q.take(immediate))
  assert.equal(trace(status),String(yield* E.fiberId))
  return trace(yield* E.exit(Q.take(normal))) + '-' + trace(yield* E.exit(Q.take(failure)))
}),'.-!')

compare('INTERRUPT',await E.runPromise(E.gen(function* () {
  const q = yield* Q.bounded(1)
  const reader = yield* E.forkChild(Q.take(q),{startImmediately:true})
  yield* F.interrupt(reader)
  assert(yield* Q.isOpen(q))
  const child = yield* E.forkChild(E.tx(E.gen(function* () {
    yield* Q.offer(q,'z')
    return yield* Q.interrupt(q)
  })))
  assert(yield* F.join(child))
  const prefix = yield* Q.take(q)
  const cause = yield* E.exit(Q.take(q))
  return prefix + (trace(cause) === String(child.id) ? 'i' : '?')
})),'zi')

compare('SNAPSHOT',await E.runPromise(E.gen(function* () {
  const q = yield* Q.unbounded()
  yield* Q.offerAll(q,Array.from('12345678'))
  yield* Q.takeN(q,7)
  yield* Q.offerAll(q,['9','0'])
  yield* Q.failCause(q,C.fail(27))
  const waiter = yield* E.forkChild(Q.awaitCompletion(q),{startImmediately:true})
  assert.equal(waiter.pollUnsafe(),undefined)
  const closing = yield* R.get(q.stateRef)
  assert.equal(closing._tag,'Closing')
  const items = Chunk.toArray(yield* H.get(q.items))
  assert.equal(items.slice(0,2).join(''),'89')
  assert.deepEqual(yield* Q.takeAll(q),items)
  yield* F.join(waiter)
  const done = yield* R.get(q.stateRef)
  assert.equal(done._tag,'Done')
  assert.equal(done.cause,closing.cause)
  return items.join('') + done.cause.reasons[0].error
})),'89027')

const output = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stm_terminal.derp'), {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['composite','shutdown','worker','snapshot']) assert.match(output.stdout + output.stderr,new RegExp('^PASS stm_terminal_' + name + '$','m'))
