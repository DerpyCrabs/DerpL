import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/stream_helpers.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length,0,ts.formatDiagnostics(diagnostics,{
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Cause:C, Pull:P, Result, Exit, Take, Effect:E, Channel, ChannelSchema:CS, Context,
  Schema:S, SchemaGetter:G, SchemaIssue } = await import(req.resolve('effect'))
const reasons = cause => cause.reasons.map(r => C.isFailReason(r) ? 'F'+r.error :
  C.isDieReason(r) ? 'D'+r.defect : 'I').join('')
const done = C.makeFailReason(C.Done(7)), other = C.makeFailReason(C.Done(9))
const fail = C.makeFailReason(7), die = C.makeDieReason(3), stop = C.makeInterruptReason(0)
let filters = 'filters '
for (const row of [[stop,done,other,die,stop,fail],[fail,stop,fail,done,other,die]]) {
  for (let size = 0; size <= row.length; size++) {
    const cause = C.fromReasons(row.slice(0,size))
    const count = cause.reasons.filter(P.isDoneFailure).length
    assert.equal(P.isDoneCause(cause),count > 0)
    const clean = P.filterNoDone(cause)
    assert.equal(Result.isSuccess(clean),!count)
    assert.equal(count ? clean.failure : clean.success,cause)
    filters += count + (count ? '-' : '+')
    const tag = P.filterDone(cause), value = P.filterDoneLeftover(cause), exit = P.doneExitFromCause(cause)
    if (Result.isSuccess(tag)) {
      assert(C.isDone(tag.success))
      assert.equal(tag.success.value,value.success)
      assert.equal(exit.value,value.success)
      filters += 'Z'+exit.value
    } else {
      assert.deepEqual(tag.failure.reasons,value.failure.reasons)
      assert.deepEqual(exit.cause.reasons,value.failure.reasons)
      filters += reasons(exit.cause)
    }
    filters += '|'
  }
}
const unit = C.makeFailReason(C.Done())
assert(C.isDone(P.filterDoneVoid(C.fromReasons([unit,stop])).success))
assert.equal(reasons(P.filterDoneVoid(C.fromReasons([unit,die])).failure),'D3')

const shift = Context.Service('stream-helpers/offset')
function source() {
  let index = 0
  return E.suspend(() => {
    if (++index === 1) return E.service(shift)
    const bad = C.makeFailReason(5)
    if (index === 3) return E.failCause(C.fromReasons([C.makeFailReason(C.Done(index)),bad,bad]))
    return C.done(index)
  })
}
const handle = z => z === 4 ? E.fail(8) : E.map(E.service(shift),n => 'Z'+(z+n))
const caught = P.catchDone(E.map(source(),n => 'A'+n),handle)
const matched = P.matchEffect(source(),{
  onSuccess: n => E.succeed('S'+(n*2)), onFailure: c => E.succeed('R'+c.reasons.length), onDone: handle
})
let effects = 'effects '
for (let i=0;i<4;i++) {
  for (const task of [caught,matched]) {
    const exit = E.runSyncExit(E.provideService(task,shift,10+i))
    effects += Exit.isSuccess(exit) ? exit.value : exit.cause.reasons.map(r => r.error === 8 ? 'H8' : 'F'+r.error).join('')
  }
  effects += '|'
}

let packets = 'take '
for (const packet of [[2,4],Exit.succeed(7),Exit.failCause(C.fromReasons([C.makeFailReason(5),die,stop]))]) {
  const task = Take.toPull(packet)
  const render = P.matchEffect(task,{
    onSuccess: chunk => E.succeed(chunk.join('')), onDone: n => E.succeed('Z'+n), onFailure: c => E.succeed(reasons(c))
  })
  const value = E.runSync(render)
  assert.equal(E.runSync(render),value)
  packets += value+'|'
}

const scale = Context.Service('stream-helpers/scale'), network = Context.Service('stream-helpers/network')
const inputSchema = S.Number.pipe(S.decodeTo(S.Number.check(S.isGreaterThanOrEqualTo(0)),{
  encode:G.transformEffect(n => E.map(E.service(shift),offset => n+offset)),
  decode:G.transform(n => n)
}))
const outputSchema = S.Number.check(S.isLessThanOrEqualTo(10)).pipe(S.decodeTo(S.Number,{
  encode:G.transform(n => n), decode:G.transformEffect(n => E.map(E.service(scale),factor => n*factor))
}))
const issues = e => {
  assert(S.isSchemaError(e))
  return SchemaIssue.makeFormatterStandardSchemaV1()(e.issue).issues
}
const middle = Channel.identity().pipe(
  Channel.mapInputError(e => E.succeed(S.isSchemaError(e) ? (assert.equal(issues(e)[0].path[0],1),81) : e)),
  Channel.mapDoneEffect(n => E.map(E.service(network),delta => n+delta))
)
const run = task => E.runPromise(task.pipe(E.scoped,E.provideService(shift,1),E.provideService(scale,3),
  E.provideService(network,5)))
const options = { inputSchema,outputSchema }
let duplex = 'duplex '
for (const [plan,explicit] of [
  [CS.duplex(middle,options),CS.encode(inputSchema)().pipe(Channel.pipeTo(middle),Channel.pipeTo(CS.decode(outputSchema)()))],
  [CS.duplexUnknown(options)(middle),CS.encodeUnknown(inputSchema)().pipe(Channel.pipeTo(middle),Channel.pipeTo(CS.decodeUnknown(outputSchema)()))]
]) {
  const consume = (channel,mode) => run(E.gen(function* () {
    let calls = 0, text = ''
    const input = E.suspend(() => {
      calls++
      if (mode === 1) return E.fail(72)
      if (calls === 3) return C.done(7)
      return E.succeed(calls === 1 ? [3,mode === 2 ? -1 : mode === 3 ? 10 : 6] : [4])
    })
    const pull = yield* Channel.toTransform(channel)(input,yield* E.scope)
    if (mode === 4) { assert.equal(calls,0); return '|' }
    for (;;) {
      const result = yield* P.matchEffect(pull,{
        onSuccess: items => E.succeed('['+items.join(',')+',]'),
        onDone: n => E.succeed('Z'+n),
        onFailure: cause => {
          const e = cause.reasons[0].error
          return E.succeed(S.isSchemaError(e) ? 'D'+issues(e)[0].path[0] : 'F'+e)
        }
      })
      text += result
      if (result[0] !== '[') break
    }
    assert.equal(calls,mode === 0 ? 3 : 1)
    return text+'|'
  }))
  for (let mode=0;mode<5;mode++) {
    const trace = await consume(plan,mode)
    assert.equal(await consume(explicit,mode),trace)
    duplex += trace
  }
}

let batches = 'batches '
for (const [input,opts] of [[[1,false,13],{}],[[1,false,13],{errors:'all'}],[[],{}],[[1,14,13],{disableChecks:true}]]) {
  const decode = CS.decodeUnknown(outputSchema,opts)()
  const exit = await E.runPromiseExit(Channel.runCollect(Channel.pipeTo(Channel.succeed(input),decode)).pipe(E.provideService(scale,2)))
  if (Exit.isSuccess(exit)) batches += exit.value[0].join(',')+','
  else {
    const errors = issues(exit.cause.reasons[0].error)
    batches += input.length ? errors[0].path[0]+'/'+errors.length : 'empty'
  }
  batches += '|'
}

let records = 'records '
const row = S.Struct({ name:S.String })
for (const onExcessProperty of ['ignore','error']) {
  const values = [{name:'a'},{name:'b',extra:1},{name:'c'}]
  const decode = CS.decodeUnknown(row,{onExcessProperty})()
  const exit = await E.runPromiseExit(Channel.runCollect(Channel.pipeTo(Channel.succeed(values),decode)))
  records += Exit.isSuccess(exit) ? exit.value[0].map(r => r.name).join('') :
    '!'+issues(exit.cause.reasons[0].error)[0].path[0]
  records += '|'
}

const expected = [filters,effects,packets,duplex,batches,records]
const test = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/channel_schema/derp.toml'],
  {cwd:root,encoding:'utf8',timeout:30000})
if (test.error) throw test.error
if (test.status !== 0) throw Error(test.stdout+test.stderr)
for (const name of ['pull_filters','pull_effects','take_packets','schema_duplex','schema_batches','schema_records'])
  assert.match(test.stdout,new RegExp('^PASS '+name+'$','m'))
assert.deepEqual(test.stdout.split(/\r?\n/).filter(s => /^(filters|effects|take|duplex|batches|records) /.test(s)),expected)
console.log('PASS stream helper declarations and',expected.length,'traces')
