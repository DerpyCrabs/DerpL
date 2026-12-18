import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../http-requirements.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { HttpApiEndpoint as E, HttpApiGroup as G, HttpApiMiddleware as M } from "effect/http-api"
  class Bias extends M.Service<Bias, { requires: "scale" | "base", provides: "bias" }>()("Bias") {}
  class Scale extends M.Service<Scale, { requires: "base", provides: "scale" }>()("Scale", { requiredForClient: true }) {}
  class Boost extends M.Service<Boost, { requires: "base" }>()("Boost") {}
  const full = E.post("full", "/full").middleware(Bias).middleware(Scale)
  const part = E.post("part", "/part").middleware(Bias)
  const group = G.make("math").add(full,part).middleware(Boost).add(E.post("plain", "/plain"))
  type Routes = G.Endpoints<typeof group>
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Check<T extends true> = T
  type Remaining = Check<Same<M.ApplyServices<Scale, "base" | "scale">, "base">>
  type Full = Check<Same<E.MiddlewareServicesWithIdentifier<Routes, "full">, "base">>
  type Part = Check<Same<E.MiddlewareServicesWithIdentifier<Routes, "part">, "base" | "scale">>
  type Plain = Check<Same<E.MiddlewareServicesWithIdentifier<Routes, "plain">, never>>
  type Provider = Check<Same<E.MiddlewareProvides<typeof full>, "scale" | "bias">>
  type Handler = Check<Same<E.ExcludeProvidedWithIdentifier<Routes,"full","base" | "scale" | "bias">, "base">>
  type Other = Check<Same<E.ExcludeProvided<typeof part,"base" | "scale" | "bias">, "base" | "scale">>
  type Requires = Check<Same<G.MiddlewareServices<typeof group>, "base" | "scale">>
  type Provides = Check<Same<G.MiddlewareProvides<typeof group>, "bias" | "scale">>
  type Client = Check<Same<G.MiddlewareClient<typeof group>, M.ForClient<Scale>>>
  type Key = Check<Same<M.MiddlewareClient<Scale>["id"], Scale>>
  type Optional = Check<Same<M.MiddlewareClient<Bias>, never>>
  type Local = Check<Same<E.MiddlewareClient<typeof part>, never>>
  type Keys = Check<Same<E.MiddlewareWithIdentifier<Routes,"full">, Bias | Scale | Boost>>
`
const program = ts.createProgram([source], options, host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Context, Effect: E, Schema: S, Layer } = await import(req.resolve('effect'))
const { HttpServer } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiMiddleware: M,
  HttpApiTest, HttpApiBuilder } = await import(req.resolve('effect/http-api'))
const base = Context.Service('Base')
const scale = Context.Service('ScaleValue')
const bias = Context.Service('BiasValue')
const Scale = M.Service()('Scale', { requiredForClient: true })
const Bias = M.Service()('Bias')
const Boost = M.Service()('Boost')
const schema = S.Struct({ n: S.Int })
const endpoint = name => Endpoint.post(name, '/' + name, { payload: schema, success: schema, disableCodecs: true })
const group = HttpApiGroup.make('math').add(endpoint('full').middleware(Bias).middleware(Scale), endpoint('part').middleware(Bias))
  .middleware(Boost).add(endpoint('plain'))
const api = HttpApi.make('Test').add(group)
assert.deepEqual([Scale.requiredForClient, Bias.requiredForClient, Boost.requiredForClient], [true,false,false])
assert.deepEqual(Object.values(group.endpoints).map(e => [...e.middlewares].map(m => m.key)),
  [['Bias','Scale','Boost'], ['Bias','Boost'], []])
const services = Layer.mergeAll(
  Layer.succeed(base, 2), Layer.succeed(scale, 90),
  Layer.succeed(Boost, next => E.flatMap(base, n => E.provideService(next, base, n + 1))),
  Layer.succeed(Scale, next => E.flatMap(base, n => E.provideService(next, scale, n + 1))),
  Layer.succeed(Bias, next => E.gen(function* () {
    return yield* E.provideService(next, bias, (yield* scale) + (yield* base))
  }))
)
const sum = ({ payload }) => E.gen(function* () {
  return { n: (yield* base) + (yield* scale) + (yield* bias) + payload.n }
})
const handlers = HttpApiBuilder.group(api, 'math', routes => routes.handle('full', sum).handle('part', sum)
  .handle('plain', ({ payload }) => E.map(base, n => ({ n: n + payload.n }))))
const client = M.layerClient(Scale, ({ request, next }) => next(request))
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const { math } = yield* HttpApiTest.groups(api, ['math'])
  const trace = ['services']
  for (const name of ['full', 'part', 'plain']) trace.push((yield* math[name]({ payload: { n: 1 } })).n)
  return trace.join('/')
}).pipe(E.provide([handlers.pipe(Layer.provide(services)), services, client, HttpServer.layerServices]))))
assert.equal(expected, 'services/15/187/3')
const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'http_group_requirements'], { encoding: 'utf8' }).split('\n')
assert.ok(log.includes('PASS http_group_requirements'))
assert.equal(log.find(line => line.startsWith('services/')), expected)
console.log('PASS HTTP group middleware requirements and scoped updates', expected)
