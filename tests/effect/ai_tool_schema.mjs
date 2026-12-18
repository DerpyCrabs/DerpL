import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const args = process.argv.slice(2)
const dir = args.find(s => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Schema, Effect, Stream, Context } = await import(req.resolve('effect'))
const { Tool, Toolkit, AiError } = await import(req.resolve('effect/ai'))
const markers = value => [value != null && Tool.TypeId in value, Tool.isUserDefined(value),
  Tool.isDynamic(value), Tool.isProviderDefined(value)]
const fixtures = [null, {}, {[Tool.TypeId]: null}, {[Tool.DynamicTypeId]: false},
  {[Tool.ProviderDefinedTypeId]: 0}, {[Tool.TypeId]: 1, [Tool.DynamicTypeId]: 0, [Tool.ProviderDefinedTypeId]: null}]
const parameters = Schema.Struct({x: Schema.Number}).annotate({description: 'Coordinates'})
const source = Tool.dynamic('typed', {parameters: {legacy: true}})
const typed = source.setParameters(parameters).setSuccess(Schema.Number).setFailure(Schema.Number)
const guarded = typed.setNeedsApproval(true)
assert.equal(guarded.needsApproval, true)
assert.deepEqual(Tool.getJsonSchema(source), {legacy: true})
const tools = [Tool.dynamic('raw', {parameters: {description: 'wire only'}}),
  Tool.dynamic('empty', {parameters: {}}), Tool.dynamic('unknown'), typed,
  Tool.make('local', {description: 'Overridden', parameters}),
  Tool.make('blank', {description:'',parameters}), Tool.make('inherited',{parameters})]
const called = []
const rows = tools.map(tool => [tool.name, markers(tool), tool.description ?? null, Tool.getDescription(tool) ?? null,
  Tool.getJsonSchema(tool, {transformer() {
    called.push(tool.name)
    return {jsonSchema: {projected: true}}
  }}), !!tool.needsApproval])
const kit = Toolkit.make(typed)
const result = await Effect.runPromise(Effect.gen(function* () {
  const bound = yield* kit
  return yield* Stream.runCollect(yield* bound.handle('typed', {x: 3}, 'c'))
}).pipe(Effect.provide(kit.toLayer({typed: ({x}) => Effect.succeed(x + 4)}))))
const expected = [fixtures.map(markers), called, rows, result[0].encodedResult]
const config = Schema.Struct({ depth: Schema.Int })
const spec = Tool.providerDefined({ id: 'acme.lookup', customName: 'Lookup', providerName: 'query',
  requiresHandler: true, args: config, parameters: Schema.Boolean, success: Schema.Boolean, failure: Schema.Boolean })
const initial = spec({depth:3, failureMode:'return'}).setParameters(parameters).setSuccess(Schema.Int)
  .setFailure(Schema.Int).annotate(Tool.Title, 'initial').annotate(Tool.Readonly, true).annotate(Tool.Meta, {v:1})
const lookup = initial.annotateMerge(Context.make(Tool.Title,'final').pipe(
  Context.add(Tool.OpenWorld,false),Context.add(Tool.Idempotent,true)))
const search = Tool.providerDefined({id:'acme.search',customName:'Search',providerName:'search',
  parameters, success:Schema.Int, failure:Schema.Int})()
const registry = Toolkit.make(lookup, search, Tool.make('local',{parameters}),Tool.dynamic('display',{execution:'client'}))
expected.push(initial.setNeedsApproval(true).needsApproval,registry.toJSON())
function mappings(tools) {
  const names = new Tool.NameMapper(tools)
  expected.push(names.customNames.map(key => [key,names.getProviderName(key)]),
    names.providerNames.map(key => [key,names.getCustomName(key)]),
    names.getCustomName('absent'), names.getProviderName('absent'))
}
mappings(Object.values(registry.tools))
const entry = (customName,providerName) => Tool.providerDefined({id:'acme.'+customName,customName,providerName})()
mappings([entry('A','first'),entry('B','first'),entry('A','second')])
expected.push(Object.values(registry.tools).map(tool => [
  tool.name,tool.id,markers(tool),!!tool.needsApproval,Tool.isClientExecuted(tool),
  Tool.isProviderDefined(tool) ? tool.requiresHandler : !Tool.isClientExecuted(tool),
  tool.failureMode,tool.providerName ?? '',tool.args ?? null,
  tool.argsSchema === config ? Tool.getJsonSchemaFromSchema(tool.argsSchema).properties.depth.type : null,
  Context.getOrElse(tool.annotations,Tool.Title,() => ''),
  Context.getOrElse(tool.annotations,Tool.Meta,() => null),
  ...[Tool.Readonly,Tool.Destructive,Tool.Idempotent,Tool.OpenWorld].map(tag => Context.get(tool.annotations,tag))
]))
const bias = Context.Service('bias')
const layer = registry.toLayer(Effect.succeed(registry.of({
  Lookup: ({x},ctx) => Effect.gen(function* () {
    const n = yield* bias
    if (x === 0) return yield* Effect.fail(n)
    yield* ctx.preliminary(x)
    return x+n
  }),
  local: () => Effect.void
})))
await Effect.runPromise(Effect.gen(function* () {
  const bound = yield* registry
  for (const [id,params,options] of [[undefined,{x:3,extra:1},{onExcessProperty:'ignore'}],
    ['strict',{x:3,extra:1},{onExcessProperty:'error'}],['reject',{x:0},undefined]]) {
    const items = yield* Stream.runCollect(yield* bound.handle('Lookup',params,id,options))
    for (const item of items) {
      expected.push([id ?? '',item.preliminary,item.isFailure,
        item.failureOrigin === 'parameters' ? item.failureOrigin : item.encodedResult])
    }
  }
  const missing = yield* Effect.flip(bound.handle('absent',{}))
  expected.push(Schema.encodeSync(Schema.toCodecJson(AiError.AiError))(missing))
}).pipe(Effect.provide(layer),Effect.provideService(bias,4)))
const command = args.includes('--miri') ? ['miri','--test','libs/ai/derp.toml'] :
  ['test','libs/ai','--sanitize','--target-dir','target/ai-tool-schema']
const trace = execFileSync(process.env.DERP || 'bin/derp',[...command,'--filter','effect_ai_tool_schema'],{encoding:'utf8'})
assert.match(trace,/^PASS effect_ai_tool_schema$/m)
assert.deepEqual(JSON.parse(trace.split(/\r?\n/).find(line => line.startsWith('[['))),expected)
console.log('PASS tool projections, provider configuration, annotations, name maps, parse options and direct dispatch')
