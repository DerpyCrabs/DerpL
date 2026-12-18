import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Effect:E, Exit, Request, RequestResolver:R } = await import(req.resolve('effect'))
const lines = []
const Caller = Context.Service('resolver-family/caller')
const number = Request.tagged('Number')
const text = Request.tagged('Text')
await E.runPromise(E.gen(function* () {
  let yields = 0
  const family = R.fromEffectTagged()({
    Number:entries => E.gen(function* () {
      const base = yield* Caller
      yield* E.provideService(E.yieldNow,Caller,91)
      yields++
      return entries.map(e => base*100+Context.get(e.context,Caller)*10+e.request.id)
    }),
    Text:entries => E.gen(function* () {
      yield* E.yieldNow
      yields++
      const base = yield* Caller
      const values = entries.map(e => base+'-'+Context.get(e.context,Caller))
      if (entries[0].request.mode === 1) return yield* E.fail(7)
      if (entries[0].request.mode === 2) return yield* E.die(8)
      return values
    })
  }).pipe(R.setDelayEffect(E.never),R.batchN(4))
  for (const mode of [0,1,2]) {
    const ids = [1,3,2,4]
    const exits = yield* E.forEach(ids,id => E.request(id<3 ? number({id}) : text({mode}),family)
      .pipe(E.provideService(Caller,id+3),E.exit),{concurrency:'unbounded'})
    let sum = 0, strings = 0, errors = 0
    exits.forEach((v,i) => {
      if (Exit.isFailure(v)) {
        const cause = v.cause.reasons[0]
        errors += cause._tag === 'Fail' ? cause.error : 10*cause.defect
      } else if (typeof v.value === 'number') sum += v.value
      else {
        assert.equal(v.value,'4-'+(ids[i]+3))
        strings += ids[i]
      }
    })
    lines.push(['family',sum,strings,errors,yields].join('/'))
  }
}).pipe(E.timeout(5000)))
const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/resolver_family.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/1 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('family/')),lines)
console.log('PASS heterogeneous hosted request family',lines.join(' '))
