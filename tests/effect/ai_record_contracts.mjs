import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Schema, SchemaIssue, Stream } = await import(req.resolve('effect'))
const { Decision, Prompt, Response, Skill, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const { AnthropicTool } = await import(req.resolve('@effect/ai-anthropic'))
const expected = []
const params = Schema.Struct({ x:Schema.Int })
const tool = Tool.make('scale',{parameters:params, success:Schema.Int, failure:params, failureMode:'return'})
const kit = Toolkit.make(tool)
const Factor = Context.Service('factor')
const build = enabled => enabled ? kit.toHandlers(kit.of({
  scale: ({x}) => Effect.map(Factor,n => x*n)
})).pipe(Effect.flatMap(handlers => Effect.provide(kit,handlers))) : Effect.fail(17)
expected.push(tool.name, await Effect.runPromise(Effect.flip(build(false))))
const bound = await Effect.runPromise(build(true))
const [event] = await Effect.runPromise(bound.handle('scale',{x:3},'c').pipe(
  Effect.flatMap(Stream.runCollect), Effect.provideService(Factor,7)))
expected.push(event.result,event.encodedResult)
const pure = tool.setNeedsApproval(({x},{toolCallId,messages}) =>
  x===1 && toolCallId==='c' && messages.length===1)
const guarded = tool.setNeedsApproval(({x},{toolCallId,messages}) =>
  Effect.succeed(x>1 && toolCallId==='c' && messages.length===1))
const context = {toolCallId:'c',messages:Prompt.make('scale').content}
const disabled = guarded.setNeedsApproval(false)
for (const t of [tool,pure,guarded,tool.setNeedsApproval(true),disabled,disabled.setNeedsApproval(undefined)]) {
  expected.push(typeof t.needsApproval === 'function' ? 'predicate' : t.needsApproval ?? null)
  for (const x of [1,3]) {
    const value = typeof t.needsApproval === 'function' ? t.needsApproval({x},context) : t.needsApproval ?? false
    expected.push(typeof value === 'boolean' ? value : await Effect.runPromise(value))
  }
}

const deferred = disabled.annotate(AnthropicTool.DeferLoading,true).annotate(Tool.Strict,false)
const immediate = deferred.annotateMerge(Context.make(AnthropicTool.DeferLoading,false))
for (const t of [deferred,immediate,deferred]) {
  expected.push(Context.get(t.annotations,AnthropicTool.DeferLoading), Tool.getStrictMode(t))
}
const padded = ' '.repeat(2400) + '{"x":0,"\\u0078":5}'
const direct = Toolkit.make(immediate)
await Effect.runPromise(Effect.gen(function* () {
  const handlers = yield* direct
  const result = yield* Stream.runCollect(yield* handlers.handle('scale',Tool.unsafeSecureJsonParse(padded)))
  expected.push(result[0].result,(yield* Effect.currentSpan).attributes.get('gen_ai.tool.call.arguments'))
}).pipe(Effect.provide(direct.toLayer({scale:({x})=>Effect.succeed(7*x)})),
  Effect.provideService(Toolkit.RecordToolArguments,true),Effect.withSpan('explicit false')))

const tree = Schema.Struct({name:Schema.String,children:Schema.Array(Schema.suspend(()=>tree))}).annotate({identifier:'Tree'})
const documents = [tree,Schema.Boolean].map(schema => Schema.toJsonSchemaDocument(schema))
for (const schema of [tree,Schema.Boolean]) {
  const projected = Tool.getJsonSchemaFromSchema(schema)
  expected.push(projected,Tool.getJsonSchema(Tool.dynamic('raw',{parameters:projected}),{
    transformer() { throw new Error('unexpected projection') }
  }))
}
expected.push(Tool.getJsonSchemaFromSchema(Schema.Boolean,{transformer(schema) {
  return {jsonSchema:{...Tool.getJsonSchemaFromSchema(schema),title:'flag'}}
}}))

const paths = ['a\0b','__proto__','constructor','a/../b','data/flag','SKILL.md','C:note','a//b','./b','']
for (const path of paths) {
  try {
    const made = Skill.make({frontmatter:{name:'go',description:'Go'},instructions:'Use',files:{[path]:'contents'}})
    expected.push(Schema.encodeSync(Schema.toCodecJson(Skill.Skill))(made))
  } catch { expected.push(null) }
}

function roundTrip(codec,wire) {
  const decode = Schema.decodeUnknownSync(codec)
  const encode = Schema.encodeSync(codec)
  try { return JSON.parse(JSON.stringify(encode(decode(wire)))) }
  catch (error) { if (Schema.isSchemaError(error)) return null; throw error }
}
const failures = [
  {x:4,extra:true}, {type:'execution-denied',reason:'no',x:3}, {type:'execution-denied',reason:''},
  {type:'execution-interrupted',reason:'stop'}, {x:false}, {}, {type:'execution-denied',reason:1},
  {_tag:'AiError',module:'Toolkit',method:'scale.handle',reason:{_tag:'ToolNotFoundError',toolName:'scale',availableTools:[]}}
]
for (const value of failures) expected.push(roundTrip(Schema.toCodecJson(Tool.failureResultSchema(tool)),value))
const inputs = [
  '{"a":1.50,"b":1e2,"a":-0,"10":1,"1":2,"c":[{"z":true,"2":null}]}',
  '[-0,1.00,1e-7,1e21,1e20,9007199254740993]', '"line\\nfeed"', 'null',
  '{"b":1,"\\u0062":3}', '{"nested":[{"constructor":{"prototype":false}}]}',
  '{"a":{"__proto__":null},"a":1}', '{"constructor":{"prototype":2},"constructor":null}',
  '{"a":1,"a":{"__proto__":null}}','[{"b":2,"b":3,"x":4}]',
  '{"k":"__proto__"}','{"\\u005f_proto__":null}', '{"incomplete":', JSON.stringify('a'.repeat(2500))
]
for (const raw of inputs) {
  try { expected.push(Toolkit.stringifyToolArguments(Tool.unsafeSecureJsonParse(raw))) }
  catch (e) { assert(e instanceof SyntaxError); expected.push(null) }
}
const images = [
  {base64:'AQI='},{url:'HTTPS://BÜCHER.Example:443/a/../b c'}, {url:'http://127.1/'},
  {url:'data:x,abc'}, {base64:'not bytes',url:'bad'}, {base64:42,url:'https://example.com'},
  {base64:''}, {url:'relative'}, {url:1}, {base64:null}, {base64:'A',mediaType:42}, {}
].map(value => ({ [Decision.ImageKey]: {mediaType:'image/png',extra:1,...value}, extra:true }))
for (const image of images) expected.push(roundTrip(Schema.toCodecJson(Decision.Image),image))
const dates = [
  'Nov 1994','Nov 6','2020.03.05','02.03.2004','Tue Nov 15 08:12:31 1994',
  'Thu Jan 1 1970 00:00:00 GMT+5','01 Jan 2001 12:00:00 +530','Jan 02 2020 5:6:7 GMT',
  '2020-02-29 12:00:00 GMT-7','(skip) 01 Jan 2000','01 (day (optional)) Jan 2001 GMT',
  '2001-01-01T04:5:06Z','2001-01-01T04:05:6Z','2001-01-01T04:05:06+5',
  '0','1','12','13','31','32','49','50','99','123','12/25','2024/2','2024-2','2024-13',
  'Sunday, 06-Nov-94 08:49:37 GMT','Mon Jan 01 2024 00:00:00 GMT+0530 (India Standard Time)',
  'Fri, 21 Nov 1997 9:55:06 -0600 (CST)','Jan 1, 2020 1:15 PM','Jan 1, 2020 GMT',
  'Sun, 06 Nov 1994 08:49:37 GMT','2024-02-29T23:59:59.1-01:30','2000-01-01T1:00Z',
  '2000-01-01T24:01','2020-01-01T24:00:00Z','2000-13-01','2000-01-32','bad'
].map(timestamp => ({type:'response-metadata',timestamp}))
for (const part of dates) expected.push(roundTrip(Response.AllParts(),part))
const skills = [
  'description: Read\nbase: &b {a: 1, b: 2}\ncopy: {<<: *b, b: 3}',
  'description: Read\nbase: &b {a: 1, b: 2}\ncopy:\n  b: 3\n  <<: [*b, {a: 5, c: 4}]',
  'description: Read\n<<: &defaults {x: 1, y: 2}\nx: 3\nagain: *defaults',
  'description: Read\n"<<": literal\n<<: {a: 1}\nvalue: <<',
  'description: Read\n<<: [{a: 1},7]','description: Read\n<<: null',
  'description: Read\n<<: {a: 1}\n<<: {b: 2}',
  'description: &title !!str 0x10\nlicense: *title\nmetadata: {version: !!str 001}',
  'description: !!str &label false\nmetadata: {version: *label}',
  'description: &description |-\n  This is\n  a test.\nlicense: *description',
  'description: Read\nvalues: &v !!seq [!!int "42", !!bool TRUE, !!float .5, !!null ~, !!float -.Inf]\ncopy: *v',
  'description: Read\nopts: &opts\n  level: 4\n  flags: [a, b]\nrefs: [*opts, &short {a: 1}, *short]',
  'description: Read\nflags: !!map {a: !!str 2, b: &f !!int 0x11, c: *f}',
  'description: &name first\nlicense: &name second\ncompatibility: *name',
  'description: *unknown', 'description: &x [*x]', 'description: !!unknown text',
  'description: text\nvalues: !!int 1.5', 'description: text\nvalues: !!seq {key: true}',
  'description: text\nvalues: [!!bool yes]', 'description: text\nvalues: !!float 0x1',
  'description: text\nvalues: &x &y test', 'description: text\nvalues: !!str *missing'
].map(header => '---\nname: read\n'+header+'\n---\n\nBody')
for (const markdown of skills) {
  const result = await Effect.runPromise(Effect.result(Skill.fromFiles({'SKILL.md':markdown})))
  if (result._tag === 'Failure') expected.push(null)
  else expected.push(Schema.encodeSync(Schema.toCodecJson(Skill.Skill))(result.success), Skill.toFiles(result.success)['SKILL.md'])
}
const history = Prompt.make('keep')
assert.equal(Prompt.make(history),history)
for (const input of ['keep',history]) expected.push(Schema.encodeSync(Prompt.Prompt)(Prompt.make(input)).content)
const messages = [
  {role:'system',options:[],content:[]},{role:'unknown'},{role:'tool',content:'wrong'},{role:'assistant'},
  {role:'assistant','~effect/ai/Prompt/Message':false,options:1,content:[
    {type:'text','~effect/ai/Prompt/Part':false,options:[],text:null}]},
  {role:'user',content:[{type:'file',data:{_tag:'URL',href:'x'}},{type:'file',data:{_tag:'Uint8Array',base64:'!'}},
    {type:'file'},{type:'file',data:null}]},

  {role:'assistant',content:[{type:'text',text:4},{type:'reasoning',text:null},
    {type:'tool-call',id:1,name:2,params:false,providerExecuted:'no'},
    {type:'tool-approval-request',approvalId:false,toolCallId:7}]},
  {role:'tool',content:[{type:'tool-approval-response',approvalId:0,approved:null,reason:1},
    {type:'tool-result',id:'a',name:2,isFailure:1,result:{},modelOutput:[{type:'text',text:false}]}]},
  {role:'user',content:[{type:'file',mediaType:3,fileName:2,data:'abc'}]}
]
assert.throws(() => Prompt.make(new Set(messages)), error => {
  const issues = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues
  const paths = issues.map(issue => '$'+issue.path.map(k =>
    typeof k === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(k) ? '.'+k : '['+JSON.stringify(k)+']'
  ).join(''))
  assert(paths.length >= 12)
  expected.push(paths)
  return true
})
const fixture = {padded,paths,documents,arguments:inputs, images, dates, skills, messages:messages.map(v => JSON.stringify(v)), failures:failures.map(v => JSON.stringify(v))}
const cmd = args.includes('--miri')
  ? ['miri','--test','libs/ai']
  : ['test','libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp',[...cmd,'--filter','effect_ai_record_contracts'],
  {encoding:'utf8', env:{...process.env,DERP_AI_CONTRACTS:JSON.stringify(fixture)}})
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout,/^PASS effect_ai_record_contracts$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual,expected)
console.log('PASS',expected.length,'values for tool records, arguments, images, dates, skills and prompt issues')
