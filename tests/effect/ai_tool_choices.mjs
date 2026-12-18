import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir,'../package.json'))
const { Cause, Context, Effect, Schema, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit } = await import(req.resolve('effect/ai'))
const ts = req('typescript')
const types = `
import type { Effect, Schema } from 'effect'
import type { AiError, LanguageModel as L, Tool, Toolkit } from 'effect/ai'
type Assert<T extends true> = T
type Equal<A,B> = [A,B] extends [B,A] ? true : false
type Strict = {run:Tool.Tool<'run',{
  parameters:Schema.Codec<{x:number},{x:number},2,1>
  success:Schema.Codec<number,number,4,3>
  failure:Schema.Codec<boolean,boolean,6,5>
  failureMode:'error'
},'multiplier'>}
type Returning = {run:Tool.Tool<'run',{
  parameters:Schema.Codec<boolean>
  success:Schema.Codec<number>
  failure:Schema.Codec<number>
  failureMode:'return'
},'add'>}
type Choice = {toolkit:Toolkit.WithHandler<Strict> | Effect.Effect<Toolkit.WithHandler<Returning>,'build','source'>}
type Manual = Choice & {disableToolCallResolution:true}
type Builders = {toolkit: Effect.Effect<Toolkit.WithHandler<Strict>,'build'> | Effect.Effect<Toolkit.WithHandler<Returning>,'build','source'>}
type Declared = {toolkit:Toolkit.Toolkit<Strict>,disableToolCallResolution:true}
type Checks = [
  Assert<Equal<L.ExtractServices<Builders>,L.ExtractServices<Choice>>>,
  Assert<Equal<L.ExtractError<Builders>,L.ExtractError<Choice>>>,
  Assert<Equal<L.ExtractServices<Declared>,1>>,
  Assert<Equal<L.ExtractError<Declared>,AiError.AiError>>,
  Assert<Equal<L.ExtractTools<Choice>,Strict|Returning>>,
  Assert<Equal<L.ExtractTools<Manual>,Strict|Returning>>,
  Assert<Equal<L.ExtractError<Choice>,AiError.AiError|boolean|'build'>>,
  Assert<Equal<L.ExtractError<Manual>,AiError.AiError|'build'>>,
  Assert<Equal<L.ExtractServices<Choice>,'multiplier'|'add'|'source'|1|2|3|4|5|6>>,
  Assert<Equal<L.ExtractServices<Manual>,'source'|1>>,
  Assert<Equal<L.ExtractTools<{}>,{}>>,
  Assert<Equal<L.ExtractServices<{}>,never>>
]
type ServiceChecks = [${Array.from({length:7},(_,i) =>
  [`${i} extends L.ExtractServices<Manual> ? false : true`,`${i} extends L.ExtractServices<Choice> ? false : true`].join(',')).join(',')}]
`
const file = resolve(dir,'../tool-choices.mts')
const settings = {strict:true,skipLibCheck:true,noEmit:true,module:ts.ModuleKind.NodeNext,target:ts.ScriptTarget.ESNext}
const host = ts.createCompilerHost(settings)
const read = host.readFile
host.readFile = path => path === file ? types : read(path)
const program = ts.createProgram([file],settings,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])
const checker = program.getTypeChecker()
const checks = program.getSourceFile(file).statements.find(s => s.name?.text === 'ServiceChecks')
const services = checker.getTypeArguments(checker.getTypeAtLocation(checks)).map(t => checker.typeToString(t) === 'true')
assert.equal(services.length,14)

const expected = []
const tree = Schema.Struct({name:Schema.String,children:Schema.Array(Schema.suspend(()=>tree))})
  .annotate({identifier:'Tree /~#',description:'A branch'})
const flag = Schema.Struct({active:Schema.Boolean}).annotate({identifier:'Flag'})
const alternate = Schema.Struct({other:Schema.Boolean}).annotate({identifier:'Flag'})
const pair = Schema.Struct({a:flag,b:alternate,c:flag}).annotate({identifier:'Pair'})
const branch = Schema.Struct({children:Schema.Array(Schema.suspend(()=>branch))})
const forest = Schema.Struct({root:branch,leaf:Schema.Struct({valid:Schema.Boolean})}).annotate({identifier:'Forest'})
const raw = Tool.dynamic('tree',{parameters:{custom:true}})
const typed = raw.setParameters(tree)
expected.push(Tool.getJsonSchemaFromSchema(tree),Tool.getJsonSchema(typed),
  Tool.getJsonSchema(Toolkit.make(typed).tools.tree),
  ...['child',false].map(name=>Schema.is(tree)({name:'root',children:[{name,children:[]}]})),
  Tool.getJsonSchema(typed,{transformer:s => ({jsonSchema:{...Tool.getJsonSchemaFromSchema(s),title:typed.name}})}),
  Tool.getJsonSchema(raw,{transformer:()=>assert.fail('bypass')}),Tool.getJsonSchemaFromSchema(pair),Tool.getJsonSchemaFromSchema(forest))

const N = Context.Service('n')
const Keep = Context.Service('keep')
const Multiplier = Context.Service('multiplier')
const Add = Context.Service('add')
const original = Tool.dynamic('run',{parameters:{type:'string'}})
  .annotate(Tool.Strict,true).annotate(Tool.Title,'Multiply').annotate(N,1)
  .annotate(Keep,true).annotate(Tool.Meta,{old:true})
const patches = Context.make(Tool.Strict,false).pipe(Context.add(Tool.Readonly,true),Context.add(N,4),Context.add(Tool.Meta,{}))
const left = original.annotateMerge(patches).setParameters(Schema.Struct({x:Schema.Int}))
  .setSuccess(Schema.Int).setFailure(Schema.Boolean).addDependency(Multiplier)
const right = Tool.make('run',{parameters:Schema.Boolean,success:Schema.Int,failure:Schema.Int,failureMode:'return'}).addDependency(Add)
function inspect(tool) {
  const tags = tool.annotations
  expected.push([Context.getOrUndefined(tags,Tool.Title) ?? '', Context.getOrUndefined(tags,Tool.Meta) ?? null,
    Object.fromEntries([N,Keep].map(key=>[key.key,Context.getOrUndefined(tags,key)]).filter(([,v])=>v!==undefined)),
    Context.get(tags,Tool.Readonly),Tool.getStrictMode(tool) ?? null])
}
inspect(original)
inspect(left)
for (const tool of [left,right]) {
  const kit = Toolkit.make(tool)
  inspect(kit.tools.run)
  const handler = tool === left ? Effect.fnUntraced(function*({x},ctx) {
    if (!x) return yield* Effect.fail(false)
    yield* ctx.preliminary(x)
    return x*(yield* Multiplier)+Context.get(tool.annotations,N)
  }) : Effect.fnUntraced(function*(value) {
    const n = yield* Add
    return value ? n+1 : yield* Effect.fail(n)
  })
  const bound = await Effect.runPromise(Effect.provide(kit,kit.toLayer({run:handler})))
  const inputs = tool === left ? [[{x:3,extra:1}],[{x:3,extra:1},{onExcessProperty:'error'}],[{x:0}]] : [[true],[false]]
  for (const [value,options] of inputs) {
    const exit = await Effect.runPromiseExit(bound.handle('run',value,undefined,options).pipe(
      Effect.flatMap(Stream.runCollect),Effect.provideService(Multiplier,5),Effect.provideService(Add,9)))
    if (exit._tag === 'Failure') {
      const origin = Context.get(Cause.annotations(exit.cause),Toolkit.FailureOrigin)
      expected.push(origin === 'handler' ? Cause.squash(exit.cause) : origin)
    } else for (const item of exit.value) expected.push([tool === left ? item.preliminary : item.isFailure,item.result,item.encodedResult])
  }
}
inspect(original)
expected.push(...services)
const inputs = [
  '{"a":1,"10":true,"1":null,"01":false,"4294967294":2,"4294967295":3}',
  '[{"x":0,"\\u0032":true,"1":"v"},{"3":false,"0":2}]',
  '{"b":1,"a":2,"\\u0062":3}', '{"constructor":null}', '{"constructor":3}',
  '{"constructor":{"prototype":null},"constructor":false}', '[{"constructor":{"prototyp\\u0065":false}}]',
  '{"constructor":[{"prototype":3}]}','{"k":[{"\\u005f_proto__":{}}]}','null','false','{"trailing":1,}',
  JSON.stringify({value:'z'.repeat(700)})
]
const echo = Toolkit.make(Tool.dynamic('echo'))
const impl = await Effect.runPromise(Effect.provide(echo,echo.toLayer({echo:()=>Effect.succeed(true)})))
for (const input of inputs) {
  let params
  try { params = Tool.unsafeSecureJsonParse(input) }
  catch (e) { assert(e instanceof SyntaxError); expected.push(null); continue }
  expected.push(JSON.stringify(params))
  for (const capture of [false,true]) {
    const attrs = await Effect.runPromise(Effect.gen(function*() {
      yield* Stream.runDrain(yield* impl.handle('echo',params,capture?'c':undefined))
      return Object.fromEntries((yield* Effect.currentSpan).attributes)
    }).pipe(Effect.provideService(Toolkit.RecordToolArguments,capture),Effect.withSpan('call')))
    expected.push(attrs)
  }
}
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/ai/tests/tool_choices.derp',
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
    '--filter','effect_ai_tool_choices'],
  {encoding:'utf8',env:{...process.env,DERP_TOOL_INPUTS:JSON.stringify(inputs)}})
if (child.status !== 0) throw new Error(child.stdout+child.stderr)
assert.match(child.stdout,/^PASS effect_ai_tool_choices$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line=>line.startsWith('[')))
assert.deepEqual(actual,expected)
console.log('PASS',expected.length,'tool schema, annotation, dispatch, service, parsing and tracing values')
