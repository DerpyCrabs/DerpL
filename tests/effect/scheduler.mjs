import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Effect: E, Exit, Scheduler: S } = await import(req.resolve('effect'))
const standard = S.getDefaultScheduler()
assert.equal(standard.executionMode, 'async')
assert.equal(new S.MixedScheduler('sync').executionMode, 'sync')
const maxOpsBeforeYield = E.runSync(S.MaxOpsBeforeYield)
assert.equal(maxOpsBeforeYield, 2048)
assert.equal(E.runSync(S.PreventSchedulerYield), false)
for (const currentOpCount of [2047, 2048]) {
  assert.equal(standard.shouldYield({ cache: { maxOpsBeforeYield }, currentOpCount }), currentOpCount === 2048)
}

async function yieldPolicy() {
  const defect = new Error('dispatch failed')
  let attempts = 0
  const scheduler = {
    executionMode: 'async',
    shouldYield: fiber => fiber.currentOpCount >= 2,
    makeDispatcher: () => ({
      scheduleTask() { if (++attempts <= 5) throw defect },
      flush() {}
    })
  }
  const fiber = E.runFork(E.forEach([1, 2, 3], E.succeed, { concurrency: 'unbounded' }), { scheduler })
  assert.deepEqual(fiber.pollUnsafe(), Exit.die(defect))
  assert.equal(attempts, 1)

  const order = []
  function chain(label) {
    let action = E.succeed(0)
    for (let i = 0; i < 100; i++) {
      action = E.map(action, n => { order.push(label); return n + 1 })
    }
    return action
  }
  const result = await E.runPromise(E.all([chain('a'), chain('b')], { concurrency: 'unbounded' })
    .pipe(E.provideService(S.MaxOpsBeforeYield, 16)))
  assert.deepEqual(result, [100, 100])
  assert(order.indexOf('b') < 100 && order.indexOf('a') < 100)
}
await yieldPolicy()

// Scheduler chooses the setImmediate branch at module initialization.
// Use another module instance for the browser globals, just as Effect does.
async function withGlobals(values, run) {
  const saved = new Map()
  try {
    for (const [name,value] of Object.entries(values)) {
      saved.set(name,Object.getOwnPropertyDescriptor(globalThis,name))
      if (value === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis,name,{ value,configurable:true,writable:true })
    }
    return await run()
  } finally {
    for (const [name,descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis,name,descriptor)
      else delete globalThis[name]
    }
  }
}

async function timerHosts() {
  const fork = E.runFork(E.withFiber(fiber => E.succeed(fiber)))
  assert.equal(fork.pollUnsafe().value,fork)
  assert.equal(fork.cache.scheduler,Context.get(Context.empty(),S.Scheduler))
  const fresh = S.Scheduler.defaultValue()
  assert.ok(fresh instanceof S.MixedScheduler)
  assert.notEqual(fork.cache.scheduler, fresh)
  assert.notEqual(fresh, S.Scheduler.defaultValue())
  const localFork = E.runFork(E.withFiber(fiber => E.succeed(fiber)), { scheduler: fresh })
  assert.equal(localFork.pollUnsafe().value, localFork)
  assert.equal(localFork.cache.scheduler, fresh)
  const prototype = S.MixedScheduler.prototype
  const makeDispatcher = prototype.makeDispatcher
  let created = 0
  try {
    prototype.makeDispatcher = function() { created++; return makeDispatcher.call(this) }
    assert.equal(E.runSyncExit(E.sync(() => 1)).value,1)
    assert.equal(created,0)
  } finally { prototype.makeDispatcher = makeDispatcher }
  let attempts = 0
  const deny = () => { attempts++; throw new Error('timer denied') }
  await withGlobals({setImmediate:deny,setTimeout:deny}, async () => {
    assert.equal(E.runSyncExit(E.as(E.yieldNow,1)).value,1)
    assert.equal(attempts,0)
    const inputs = Array.from({length:maxOpsBeforeYield*3},(_,i) => i)
    assert.deepEqual(await E.runPromise(E.forEach(inputs,i => E.succeed(i))),inputs)
    assert(attempts > 0)
    const cancel = S.setImmediate(() => assert.fail('cancelled microtask'))
    cancel()
    await Promise.resolve()
  })

  const Browser = await withGlobals({setImmediate:undefined},
    () => import(pathToFileURL(req.resolve('effect/Scheduler')).href + '?browser'))
  const posted = [], timers = []
  await withGlobals({
    scheduler:{postTask:task => posted.push(task)},
    setTimeout:(task,delay) => { assert.equal(delay,0); timers.push(task) }
  }, () => {
    const queue = new Browser.MixedScheduler().makeDispatcher()
    let runs = 0
    queue.scheduleTask(() => runs++,0)
    queue.flush()
    posted.shift()()
    assert.equal(runs,1)
    const defect = new Error('boom')
    queue.scheduleTask(() => { throw defect },0)
    posted.shift()()
    assert.equal(timers.length,1)
    assert.throws(timers.shift(),e => e === defect)
  })

  const messages = []
  class Channel {
    port1 = {}
    port2 = {postMessage:() => messages.push(() => this.port1.onmessage())}
  }
  await withGlobals({scheduler:undefined,onmessage:null,MessageChannel:Channel}, () => {
    const queue = new Browser.MixedScheduler().makeDispatcher()
    let order = ''
    queue.scheduleTask(() => { order += 'a' },0)
    queue.flush()
    queue.scheduleTask(() => { order += 'b' },0)
    messages.shift()()
    assert.equal(order,'a')
    messages.shift()()
    assert.equal(order,'ab')
  })
  for (const host of [{scheduler:undefined,onmessage:undefined},
    {scheduler:{},onmessage:null,MessageChannel:undefined}]) {
    const handles = [], cancelled = []
    await withGlobals({...host,
      setTimeout:task => { const handle = {task}; handles.push(handle); return handle },
      clearTimeout:handle => cancelled.push(handle)
    }, () => {
      const queue = new Browser.MixedScheduler().makeDispatcher()
      queue.scheduleTask(() => {},0)
      queue.flush()
      assert.equal(handles.length,1)
      assert.equal(cancelled.length,1)
      assert.equal(cancelled[0],handles[0])
    })
  }
}
await timerHosts()

let next
let starts = 0
let cancellations = 0
const scheduler = new S.MixedScheduler('async', run => {
  assert.equal(next, undefined)
  starts++
  next = run
  return () => { next = undefined; cancellations++ }
})
const queue = scheduler.makeDispatcher()
let trace = ''
function submit(priority, letter) {
  queue.scheduleTask(() => {
    trace += letter
    if (letter === 'b') submit(-100, 'y')
    if (letter === 'y') submit(-200, 'z')
  }, priority)
}
for (const [priority, letter] of [[4, 'a'], [-2, 'b'], [4, 'c'], [0, 'd'], [-2, 'e']]) submit(priority, letter)
assert.equal(starts, 1)
const first = next
next = undefined
first()
assert.equal(starts, 2)
trace += '|'
submit(0, 'f')
queue.flush()
assert.equal(next, undefined)
assert.equal(cancellations, 2)
const cancel = S.setImmediate(() => assert.fail('cancelled callback ran'))
cancel()
await new Promise(resolve => S.setImmediate(resolve))
let immediate = ''
const local = new S.MixedScheduler('sync')
const outer = standard.makeDispatcher()
const inner = local.makeDispatcher()
await E.runPromise(E.gen(function* () {
  assert.equal(yield* S.Scheduler, standard)
  const post = letter => E.map(S.Scheduler, current => {
    immediate += current.executionMode[0]
    return current.setImmediate(() => { immediate += letter })
  })
  const enqueue = letter => E.map(S.Scheduler, current => {
    immediate += current.executionMode[0]
    const dispatcher = current === standard ? outer : inner
    dispatcher.scheduleTask(() => { immediate += letter }, 0)
  })
  yield* enqueue('1')
  yield* E.gen(function* () {
    const cancel = yield* post('x')
    cancel()
    yield* enqueue('2')
  }).pipe(E.provideService(S.Scheduler, local))
  yield* enqueue('3')
  inner.flush()
  outer.flush()
}))
assert.equal(immediate, 'assa213')
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/scheduler.derp'] : ['test', 'tests/pass/scheduler.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_SCHEDULER: trace, DERP_IMMEDIATE: immediate }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['priority_turns', 'interrupted_dispatch', 'operation_budget', 'dispatcher_cross_thread', 'contextual_immediate']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
