import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const lib = await import(req.resolve('effect'))
const { Effect: E, Queue, PubSub, TxQueue, Context, Layer, Order, Schedule, Stream, Sink,
  Exit, Cause, Semaphore, PartitionedSemaphore, RequestResolver, Resource, Pool, Scope } = lib


// Keep exported guards as the authority for presence versus value tests.
// A null guard means the public interface specifies a property only.
const markers = [
  ['~effect/Schedule', lib.Schedule.isSchedule],
  ['~effect/Context', lib.Context.isContext],
  ['~effect/Context/Service', lib.Context.isKey],
  ['~effect/Context/Reference', lib.Context.isReference],
  ['~effect/Layer', lib.Layer.isLayer],
  ['~effect/Layer/MemoMap', null],
  ['~effect/Effect', lib.Effect.isEffect],
  ['~effect/Exit', lib.Exit.isExit],
  ['~effect/Cause', lib.Cause.isCause],
  ['~effect/Cause/Reason', lib.Cause.isReason],
  ['~effect/Channel', lib.Channel.isChannel],
  ['~effect/Stream', lib.Stream.isStream],
  ['~effect/Sink', lib.Sink.isSink],
  ['~effect/Logger', lib.Logger.isLogger],
  ['~effect/Scope', null],
  ['~effect/Scope/Closeable', null],
  ['~effect/ScopedRef', null],
  ['~effect/Resource', lib.Resource.isResource],
  ['~effect/Queue', lib.Queue.isQueue],
  ['~effect/Queue/Enqueue', lib.Queue.isEnqueue],
  ['~effect/Queue/Dequeue', lib.Queue.isDequeue],
  ['~effect/PubSub', lib.PubSub.isPubSub],
  ['~effect/PubSub/Subscription', lib.PubSub.isSubscription],
  ['~effect/Deferred', lib.Deferred.isDeferred],
  ['~effect/Latch', lib.Latch.isLatch],
  ['~effect/Semaphore', lib.Semaphore.isSemaphore],
  ['~effect/PartitionedSemaphore', lib.PartitionedSemaphore.isPartitionedSemaphore],
  ['~effect/Pool', lib.Pool.isPool],
  ['~effect/Cache', null],
  ['~effect/RequestResolver', lib.RequestResolver.isRequestResolver],
  ['~effect/Fiber', lib.Fiber.isFiber],
  ['~effect/FiberSet', lib.FiberSet.isFiberSet],
  ['~effect/FiberMap', lib.FiberMap.isFiberMap],
  ['~effect/FiberHandle', lib.FiberHandle.isFiberHandle],
  ['~effect/TxChunk', lib.TxChunk.isTxChunk],
  ['~effect/TxDeferred', lib.TxDeferred.isTxDeferred],
  ['~effect/TxHashMap', lib.TxHashMap.isTxHashMap],
  ['~effect/TxHashSet', lib.TxHashSet.isTxHashSet],
  ['~effect/TxPriorityQueue', lib.TxPriorityQueue.isTxPriorityQueue],
  ['~effect/TxPubSub', lib.TxPubSub.isTxPubSub],
  ['~effect/TxQueue', lib.TxQueue.isTxQueue],
  ['~effect/TxQueue/Enqueue', lib.TxQueue.isTxEnqueue],
  ['~effect/TxQueue/Dequeue', lib.TxQueue.isTxDequeue],
  ['~effect/TxReentrantLock', lib.TxReentrantLock.isTxReentrantLock],
  ['~effect/TxRef', lib.TxRef.isTxRef],
  ['~effect/TxSemaphore', lib.TxSemaphore.isTxSemaphore],
  ['~effect/TxSubscriptionRef', lib.TxSubscriptionRef.isTxSubscriptionRef],
  ['~effect/Cause/NoSuchElementError', lib.Cause.isNoSuchElementError],
  ['~effect/Cause/TimeoutError', lib.Cause.isTimeoutError],
  ['~effect/Cause/IllegalArgumentError', lib.Cause.isIllegalArgumentError],
  ['~effect/Cause/ExceededCapacityError', lib.Cause.isExceededCapacityError],
  ['~effect/Cause/AsyncFiberError', lib.Cause.isAsyncFiberError],
  ['~effect/Cause/UnknownError', lib.Cause.isUnknownError],
  ['~effect/Cause/Done', lib.Cause.isDone],
  ['~effect/Metric', lib.Metric.isMetric],
  ['~effect/FiberDiagnostics', lib.FiberDiagnostics.isFiberDiagnostics],
  ['~effect/Ref', null],
  ['~effect/SynchronizedRef', null],
  ['~effect/SubscriptionRef',lib.SubscriptionRef.isSubscriptionRef],
  ['~effect/ErrorReporter', null],
  ['~effect/Cron',lib.Cron.isCron],
  ['~effect/Cron/CronParseError',lib.Cron.isCronParseError]
]
const reports = []
const inspect = (name, value) => {
  const fields = ['ids/' + name]
  for (const [key, guard] of markers) {
    if (guard !== null) assert.equal(typeof guard,'function',key)
    const present = value != null && key in value
    const accepted = guard === null ? present : guard(value ?? {})
    if (!present) {
      assert(!accepted, name + ' ' + key)
      continue
    }
    const kind = value[key] === key ? 'i' : value[key] ? 't' : 'f'
    fields.push(key + (accepted ? '+' : '-') + kind)
  }
  reports.push(fields.join(' '))
}
const base = Object.fromEntries(markers.map(([id]) => [id, id]))
const foreign = [
  null,
  [],
  {},
  {"~effect/Context/Reference":false,"~effect/Metric":"wrong","~effect/TxDeferred":0},
  {"~effect/Context/Reference":[],"~effect/Metric":"~effect/Metric","~effect/Queue/Enqueue":false},
  {"~effect/Context/Reference":"","~effect/Metric":0,"~effect/Fiber/unknown":true},
  {"~effect/Context/Reference":0,"~effect/Metric":true,"~effect/Effect":null},
  {"~effect/Context/Reference":"yes","~effect/Metric":{},"~effect/Context/Service":null}
]

await E.runPromise(E.scoped(E.gen(function* () {
  const queue = yield* Queue.bounded(2)
  const tx = yield* TxQueue.bounded(3)
  const pub = yield* PubSub.bounded(2)
  const sub = yield* PubSub.subscribe(pub)
  const ref = Context.Reference('test.ref',{defaultValue: () => 1})
  const key = Context.Service('test.key')
  assert(Context.isKey(ref) && Context.isKey(key) && Context.isReference(ref) && !Context.isReference(key))
  assert(!Context.isKey(Context.empty()))
  assert(Queue.isEnqueue(queue) && Queue.isDequeue(queue) && !Queue.isDequeue(tx))
  assert(TxQueue.isTxDequeue(tx) && TxQueue.isTxEnqueue(tx) && !TxQueue.isTxEnqueue(queue))
  assert(PubSub.isSubscription(sub) && !PubSub.isSubscription(pub))
  const items = {
    Context: Context.empty(), Schedule: Schedule.recurs(1), Layer: Layer.succeed(key)(1),
    Stream: Stream.make(1), Sink: Sink.drain, Exit: Exit.succeed(1), Cause: Cause.fail(1),
    Channel: lib.Channel.succeed(1), Logger: lib.Logger.make(() => {}), Effect: E.succeed(1), Scope: yield* Scope.make(), Queue: queue, TxQueue: tx, PubSub: pub,
    Semaphore: Semaphore.makeUnsafe(2), PartitionedSemaphore: PartitionedSemaphore.makeUnsafe({permits:2}),
    RequestResolver: RequestResolver.make(() => E.void),
    Resource: yield* Resource.manual(E.succeed(0)), Pool: yield* Pool.make({acquire:E.succeed(1),size:2}),
    Fiber: yield* E.forkChild(E.void)
  }
  for(const name of ['TxChunk','TxHashSet','TxHashMap']) items[name] = yield* lib[name].empty()
  items.TxPriorityQueue = yield* lib.TxPriorityQueue.empty(Order.Number)
  items.TxPubSub = yield* lib.TxPubSub.bounded(2)
  for(const name of ['TxDeferred','TxReentrantLock','TxRef','TxSemaphore','TxSubscriptionRef','Latch','Deferred','FiberSet','FiberMap']) {
    items[name] = yield* lib[name].make(...(['TxRef','TxSemaphore','TxSubscriptionRef'].includes(name) ? [2] : []))
  }
  for (const [family,value] of Object.entries(items)) {
    if (family === 'Scope') {
      assert('~effect/Scope/Closeable' in value)
      continue
    }
    const guard = lib[family]['is'+family]
    assert.equal(guard(value),true,family)
    assert.equal(guard({}),false,family)
  }
  assert(!PartitionedSemaphore.isPartitionedSemaphore(items.Semaphore))
  assert(!lib.TxRef.isTxRef(items.TxSubscriptionRef))
  assert(!Exit.isExit(items.Cause))
  assert(Cause.isReason(items.Cause.reasons[0]) && !Cause.isReason(items.Cause))
  assert(E.isEffect(items.Exit) && !E.isEffect(items.Cause))
  assert(!Stream.isStream(items.Sink) && !Sink.isSink(items.Stream))
  assert(!lib.Fiber.isFiber(items.FiberMap))
  Object.assign(items,{
    Effect: E.sync(() => 1), Key:key, Reference:ref, Subscription:sub, Reason:items.Cause.reasons[0],
    Metric:lib.Metric.counter('count'), MemoMap:Layer.makeMemoMapUnsafe(), FiberHandle:yield* lib.FiberHandle.make(),
    Cache:yield* lib.Cache.make({lookup:E.succeed,capacity:1}), ScopedRef:yield* lib.ScopedRef.make(() => 1)
  })
  Object.assign(items,{
    Ref: lib.Ref.makeUnsafe(1), SynchronizedRef: lib.SynchronizedRef.makeUnsafe(1),
    SubscriptionRef: yield* lib.SubscriptionRef.make(1), Cron: lib.Cron.parseUnsafe('* * * * *'),
    CronParseError: lib.Cron.parse("bad").failure,
    ErrorReporter: lib.ErrorReporter.make(() => {})
  })
  for (const [name,value] of Object.entries(items)) inspect(name,value)
  inspect('Done',Cause.Done(5))
  for (const kind of ['NoSuchElement','Timeout','IllegalArgument','ExceededCapacity','AsyncFiber','Unknown']) {
    inspect(Cause[kind + 'ErrorTypeId'],new Cause[kind + 'Error'](1))
  }
  yield* Scope.close(items.Scope,Exit.void)
})))
inspect('base',base)
for (const value of [false,{},undefined]) {
  inspect('all',Object.fromEntries(markers.map(([id]) => [id,value === undefined ? id : value])))
}
inspect('all',{})
for (const input of foreign) {
  inspect('own',input)
  inspect('inherited',Object.assign(Object.create(base),input))
}
const path = 'tests/pass/effect_families.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const stdout = execFileSync(process.env.DERP || 'bin/derp',args,{encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))})
const actual = stdout.split('\n').filter(line => line.startsWith('ids/'))
assert.deepEqual(actual.sort(),reports.sort())
console.log(`PASS ${reports.length} snapshots, ${markers.length} marker keys, native values, foreign and inherited properties`)
