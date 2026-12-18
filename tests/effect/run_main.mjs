import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/run_main.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const { Cause, Context, Effect: E, Exit, Fiber, Logger, References, Runtime: R } = await import(req.resolve('effect'))
// Exercise the host-specific keep-alive mechanism, including a denied timer.
// Native main_lifecycle verifies completion without an optional observer.
for (const blocked of [false,true]) {
  const { setInterval,clearInterval } = globalThis
  const handle = {}
  let attempts = 0
  const stopped = []
  try {
    globalThis.setInterval = () => {
      attempts++
      if (blocked) throw new Error('blocked')
      return handle
    }
    globalThis.clearInterval = timer => stopped.push(timer)
    const code = await new Promise(resolve => {
      R.makeRunMain(({fiber,teardown}) => {
        fiber.addObserver(exit => teardown(exit,resolve))
      })(E.void)
    })
    assert.equal(code,0)
    assert.equal(attempts,1)
    assert.equal(stopped.length,blocked ? 0 : 1)
    if (!blocked) assert.equal(stopped[0],handle)
  } finally {
    Object.assign(globalThis,{setInterval,clearInterval})
  }
}

const expected = []
const marked = (code, reported) => ({ [R.errorExitCode]: code, [R.errorReported]: reported })
const markers = [null,12,marked(false,0),marked(0,false),{},marked(31,true)]
expected.push(['markers',R.errorExitCode,R.errorReported,R.InterruptExitCode.key,
  ...markers.map(e => R.getErrorExitCode(e) + (R.getErrorReported(e) ? '+' : '-'))].join(' '))

const annotation = code => Context.make(R.InterruptExitCode,code)
const interrupt = (id,code) => Cause.annotate(Cause.interrupt(id),annotation(code))
const zero = interrupt(1,0), seven = interrupt(2,7), external = Cause.interrupt()
const failure = Cause.fail(marked(17)), defect = Cause.die(marked(29))
const codes = ['codes']
for (const cause of [Cause.empty,zero,Cause.combine(seven,zero),Cause.combine(zero,seven),
  Cause.combine(seven,external),Cause.combine(external,seven),Cause.combine(interrupt(4,-9),interrupt(5,-3)),
  Cause.combine(seven,defect),Cause.combine(Cause.combine(defect,zero),failure),Cause.combine(failure,Cause.fail({}))]) {
  R.defaultTeardown(Exit.failCause(cause),code => codes.push(code))
}
expected.push(codes.join(' '))

for (let n = 0; n < 16; n++) {
  let events = '', logged = 0
  const started = Promise.withResolvers(), complete = Promise.withResolvers()
  const finalizing = Promise.withResolvers(), resume = Promise.withResolvers()
  const run = R.makeRunMain(({ fiber, teardown }) => {
    assert.equal(fiber.pollUnsafe(),undefined)
    if (n === 15) fiber.interruptUnsafe(8,annotation(4))
    events += '1'
    const logger = Logger.make(record => {
      assert.equal(record.logLevel,'Error')
      assert.equal(record.fiber.id,fiber.id)
      assert.deepEqual(record.message,[])
      events += '4'
      logged = record.cause.reasons.length
    })
    let context = Context.add(fiber.context,Logger.CurrentLoggers,new Set([logger]))
    if (n === 10) context = Context.add(context,References.MinimumLogLevel,'Fatal')
    fiber.setContext(context)
    fiber.addObserver(exit => teardown(exit,code => {
      events += '6'
      const value = Exit.isSuccess(exit) ? exit.value : exit.cause.reasons.map(r => r._tag[0]).join('')
      complete.resolve(['main',n,events,code,logged,value].join(' '))
    }))
  })
  const suspended = [6,7,11].includes(n)
  const body = E.withFiber(fiber => {
    events += '2'
    started.resolve(fiber)
    if (n === 0 || n === 8 || n === 14) return E.succeed(41)
    if (suspended) return E.never
    if (n === 12) return E.failCause(Cause.interrupt(9))
    if (n === 5) return E.die(marked(27))
    return E.fail(n === 1 ? {} : n === 2 ? marked(0,true) : marked(17,n === 3 || n === 13 ? false : undefined))
  })
  const main = E.ensuring(body,E.suspend(() => {
    events += '3'
    if (n === 14) return E.promise(() => {
      finalizing.resolve()
      return resume.promise
    })
    return [8,9,11,12,13].includes(n) ? E.die(marked(32)) : E.void
  }))
  const options = { disableErrorReporting: n === 4 }
  if (n === 4 || n === 5) options.teardown = (exit,deliver) => {
    events += '5'
    R.defaultTeardown(exit,code => deliver(code+10))
  }
  if (n % 2) run(options)(main)
  else run(main,options)
  if (suspended) await E.runPromise(Fiber.interruptAs(await started.promise,9,n === 6 ? undefined : annotation(0)))
  if (n === 14) {
    await finalizing.promise
    const fiber = await started.promise
    fiber.interruptUnsafe(8,annotation(3))
    fiber.interruptUnsafe(9,annotation(7))
    resume.resolve()
  }
  expected.push(await complete.promise)
}

const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/run_main.derp'],
  { cwd:root,encoding:'utf8',timeout:60000 })
assert.deepEqual(output.split('\n').filter(line => /^(markers|codes|main) /.test(line)),expected)
assert.match(output,/3 passed, 0 failed/)
console.log('PASS Runtime markers, teardown and main fiber',expected)
