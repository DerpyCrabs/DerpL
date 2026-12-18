import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause,Context:C,Effect:E,Layer:L,References,Schema } = await import(req.resolve('effect'))
const { Atom } = await import(req.resolve('effect/reactivity'))

// Only reload the two modules that perform engine detection. Their
// dependencies already ran, so their own probes cannot affect the count.
const dist = pathToFileURL(req.resolve('effect'))
const HostError = globalThis.Error
const savedLimit = HostError.stackTraceLimit
for (const limit of [10, 0]) {
  const depths = []
  let stackReads = 0
  const formattingLimits = []
  const reload = name => import(new URL(name + '.js?capture=' + limit, dist))
  try {
    HostError.stackTraceLimit = limit
    globalThis.Error = new Proxy(HostError, { construct(target, args, type) {
      depths.push(target.stackTraceLimit)
      return new Proxy(Reflect.construct(target, args, type), { get(error, key) {
        if (key === 'stack') { stackReads++; formattingLimits.push(HostError.stackTraceLimit) }
        return Reflect.get(error, key)
      }})
    }})
    await reload('Utils')
    assert.deepEqual(depths.splice(0), limit ? [2] : [])
    assert.equal(HostError.stackTraceLimit, limit)
    assert.deepEqual(formattingLimits.splice(0), limit ? [limit] : [])
    await reload('internal/effect')
    assert.deepEqual(depths.splice(0), limit ? [1] : [])
    assert.equal(HostError.stackTraceLimit, limit)
    assert.deepEqual(formattingLimits.splice(0), limit ? [limit] : [])
    if (!limit) assert.equal(stackReads, 0)
    stackReads = 0
    const named = Atom.make(0).pipe(Atom.withLabel('counter'))
    const entry = Atom.make(0).pipe(Atom.serializable({key:'count',schema:Schema.Number}))
    assert.deepEqual([named.label[0],entry.label[0],stackReads], ['counter','count',0])
    const location = named.label[1]
    assert.equal(stackReads, limit ? 1 : 0)
    const other = entry.label[1]
    assert.deepEqual([named.label[1],entry.label[1]], limit ? [location,other] : ['',''])
    assert.equal(stackReads, limit ? 2 : 0)
    if (!limit) assert.deepEqual(depths, [])
  } finally {
    globalThis.Error = HostError
    HostError.stackTraceLimit = savedLimit
  }
}
let expected = 'frames', reads = 0
const render = stack => {
  for (let frame=stack; frame; frame=frame.parent) expected += '|' + frame.name + '@' + (frame.stack() ?? '')
}
const provider = label => ({captureStackTrace:() => { reads++; return label }})
await E.runPromise(E.scoped(E.gen(function* () {
  const parent = yield* E.makeSpanScoped('parent')
  const result = C.Service('frame')
  const read = L.effect(result,References.CurrentStackFrame)
  const build = layer => E.map(E.scoped(L.build(layer)),ctx => C.get(ctx,result))

  // The default provider captures each wrapper independently at recipe
  // construction, before either build or inspection.
  const limit = Error.stackTraceLimit
  let automatic, off
  try {
    Error.stackTraceLimit = 0
    off = L.withParentSpan(read,parent)
    const owned = L.withSpan(read,'owned',{captureStackTrace:true})
    automatic = L.withParentSpan(owned,parent,{captureStackTrace:true})
    assert.equal(Error.stackTraceLimit,0)
  } finally { Error.stackTraceLimit = limit }
  assert.equal((yield* build(off)).stack(),undefined)
  const sites = yield* build(automatic)
  assert.match(sites.stack(),/span_capture\.mjs:\d+:\d+/)
  assert.match(sites.parent.stack(),/span_capture\.mjs:\d+:\d+/)
  assert.notEqual(sites.stack(),sites.parent.stack())
  const direct = yield* E.exit(E.withParentSpan(
    E.withSpan(E.fail(7),'inner',{captureStackTrace:true}),parent,{captureStackTrace:true}))
  const failureSites = C.get(Cause.annotations(direct.cause),Cause.StackTrace)
  const js = readFileSync(import.meta.filename,'utf8').split('\n')
  for (const [frame, source] of [[sites, 'const owned = L.withSpan'],[sites.parent,'automatic = L.withParentSpan'],
    [failureSites,'E.withSpan(E.fail(7)'],[failureSites.parent,'const direct = yield* E.exit(E.withParentSpan']]) {
    const line = js.findIndex(text => text.trimStart().startsWith(source)) + 1
    assert.ok(frame.stack().includes('span_capture.mjs:' + line + ':'), frame.stack())
  }

  for (const trace of [provider('registration'),provider('explicit'),{captureStackTrace:false}]) {
    const before = reads
    const wrapped = L.withParentSpan(L.withSpan(read,'owned',trace),parent,trace)
    const chain = yield* build(wrapped)
    assert.equal(reads,before)
    render(chain)
  }
  render(yield* build(L.withParentSpan(read,parent,provider('evaluation'))))
  const failure = yield* E.exit(E.withParentSpan(
    E.withSpan(E.fail(7),'inner',{captureStackTrace:false}),parent,provider('evaluation')))
  render(C.get(Cause.annotations(failure.cause),Cause.StackTrace))
  assert.equal(reads,6)
})))

const priorLimit = Error.stackTraceLimit
try {
  Error.stackTraceLimit = 0
  const hidden = E.runSync(E.withSpan(References.CurrentStackFrame,'hidden'))
  assert.equal(hidden.name,'hidden')
  assert.equal(hidden.stack(),undefined)
  const visible = E.runSync(E.withSpan(References.CurrentStackFrame,'visible',{captureStackTrace:true}))
  assert.match(visible.stack(),/span_capture\.mjs:\d+:\d+/)
  assert.equal(Error.stackTraceLimit,0)
} finally {
  Error.stackTraceLimit = priorLimit
}
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/span_capture.derp'],
  {cwd:root,encoding:'utf8'})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS span_capture$/m)
assert.match(run.stdout,/^PASS deferred_function_frames$/m)
assert.match(run.stdout,/^PASS disabled_location_capture$/m)
assert.match(run.stdout,/^PASS lazy_subscription_labels$/m)
assert.match(run.stdout,/^PASS runtime_capture_initialization$/m)
assert.match(run.stdout,/^PASS startup_depths$/m)
assert.deepEqual(run.stdout.split('\n').filter(line => line.startsWith('frames|')),[expected])
const source = readFileSync(resolve(root,'tests/pass/span_capture.derp'),'utf8').split('\n')
const explicitLine = source.findIndex(text => text.includes('}.at_caller()')) + 1
assert.ok(explicitLine > 0 && run.stdout.split('\n').some(line => line.endsWith('span_capture.derp:' + explicitLine)))
const sites = run.stdout.split('\n').find(line => line.startsWith('sites|')).split('|').slice(1)
assert.equal(sites.length,4)
for (const [i, [name, expr]] of [['owned','let located = memo.with_span'],['parent','let nested = memo.with_parent_span'],
  ['inner','return inside.with_span'],['parent','let direct = rt.with_parent_span']].entries()) {
  const line = source.findIndex(text => text.trimStart().startsWith(expr)) + 1
  assert.ok(line > 0 && sites[i].startsWith(name+'@') && sites[i].endsWith('span_capture.derp:'+line),sites[i])
}
console.log('PASS layer and runtime location providers',expected)
