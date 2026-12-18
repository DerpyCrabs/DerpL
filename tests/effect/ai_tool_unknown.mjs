import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit, Response } = await import(req.resolve('effect/ai'))
const expected = [], responses = []
const inputs = [null, true, 17, 'a\nb', [0, {ok:true}], {nested:[null,{v:2}]},
  {type:'execution-denied', reason:'no', custom:1}]
for (const name of ['echo','fail','strict']) {
  const tool = Tool.dynamic(name, {failure: Schema.Unknown, failureMode: name === 'strict' ? 'error' : 'return'})
  const kit = Toolkit.make(tool)
  assert.equal(tool.successSchema, Schema.Unknown)
  expected.push([Tool.getJsonSchema(tool), Tool.getJsonSchemaFromSchema(tool.successSchema),
    Tool.getJsonSchemaFromSchema(tool.failureSchema)])
  const handlers = await Effect.runPromise(kit.toHandlers({
    [name]: (v,ctx) => name === 'echo' ? Effect.as(ctx.preliminary(v), v) : Effect.fail(v)
  }))
  const bound = await Effect.runPromise(Effect.provide(kit, handlers))
  for (const input of inputs) {
    const run = Effect.flatMap(bound.handle(name,input,'x'),Stream.runCollect)
    if (name === 'strict') expected.push(await Effect.runPromise(Effect.flip(run)))
    else for (const item of await Effect.runPromise(run)) {
      expected.push([item.isFailure, item.preliminary, item.encodedResult, item.result])
    }
  }
  if (name === 'echo') {
    const schema = Response.AllParts(kit)
    for (const payload of [{type:'tool-call',params:[1,null]},
      {type:'tool-result',isFailure:false,result:{ok:1}}, {type:'tool-result',isFailure:true,result:[false]}]) {
      const value = Schema.decodeUnknownSync(schema)({...payload,id:'x',name})
      responses.push(Schema.encodeSync(schema)(value))
    }
  }
}
const parameters = Schema.Unknown.pipe(Schema.decodeTo(Schema.Boolean, SchemaTransformation.transform({
  decode: Array.isArray, encode: value => value ? [] : null
})))
const array = Tool.dynamic('array', { parameters:{type:'object'}, success:Schema.Boolean, failure:Schema.Boolean })
  .setParameters(parameters)
const mapped = Toolkit.make(array)
expected.push(Tool.getJsonSchema(array))
const registry = await Effect.runPromise(mapped.toHandlers({array: value => Effect.succeed(value)}))
const active = await Effect.runPromise(Effect.provide(mapped, registry))
for (const input of [[1,2],null,{}]) {
  const values = await Effect.runPromise(Effect.flatMap(active.handle('array', input, 'x'), Stream.runCollect))
  for (const item of values) expected.push(item.encodedResult, Schema.encodeSync(parameters)(item.result))
}
expected.push(...responses)
const cmd = args.includes('--miri') ? ['miri','--test','libs/ai/derp.toml'] : ['test','libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd,'--filter','effect_ai_tool_unknown'],{encoding:'utf8'})
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout, /^PASS effect_ai_tool_unknown$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
console.log('PASS', inputs.length * 3 + 3, 'dynamic AI tool calls and 3 response round trips')
