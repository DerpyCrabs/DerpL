import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const req = createRequire(resolve(args.find(x => x !== '--miri') ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Layer, Schema } = await import(req.resolve('effect'))
const { Chat, Decision, DecisionModel, EmbeddingModel, LanguageModel, TranscriptionModel, Model,
  Prompt, Response, Toolkit } = await import(req.resolve('effect/ai'))
const never = () => Effect.die('unexpected provider invocation')
const expected = []
function check(value, key) {
  assert.equal(value[key],key)
  expected.push(key)
}
check(await Effect.runPromise(Chat.empty),Chat.TypeId)
check(Decision.make({input:Schema.Int,decisions:{q:Decision.probability({instructions:'ok?'})}}),Decision.TypeId)
for (const [service,opts] of [[DecisionModel,{decide:never}],[EmbeddingModel,{embedMany:never}],
    [LanguageModel,{generateText:never,streamText:never}],[TranscriptionModel,{transcribe:never}]]) {
  check(await Effect.runPromise(service.make(opts)),service.TypeId)
}
check(Model.make('provider','text',Layer.empty),'~effect/ai/Model')
const prompt = Prompt.make('hello')
check(prompt,'~effect/ai/Prompt')
check(prompt.content[0],'~effect/ai/Prompt/Message')
check(prompt.content[0].content[0],'~effect/ai/Prompt/Part')
check(Response.makePart('text',{text:'hello'}),'~effect/ai/Response/Part')
check(Toolkit.make(),'~effect/ai/Toolkit')
const image = Schema.toCodecJson(Decision.Image)
const encode = Schema.encodeSync(image)
const decode = Schema.decodeUnknownSync(image)
const wire = encode({mediaType:'image/png',data:new Uint8Array([0,127,255,10])})
assert.deepEqual(encode(decode(wire)),wire)
expected.push(JSON.stringify(wire))
for (const url of ["https://a.example/p", "data:image/png;base64,AwQ=", "HTTPS://BÜCHER.Example:443/a/../b c", "http://0x7f.1/", "https://%23/", "https://aא/", "1:bad", "https://"]) {
  try {
    const value = decode({ [Decision.ImageKey]: { mediaType: 'image/png', url } })
    expected.push(value.data.href, JSON.stringify(encode(value)))
  }
  catch { expected.push('invalid') }
}
const cmd = args.includes('--miri') ? ['miri','--test','libs/ai'] : ['test','libs/ai','--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp',[...cmd,'--filter','ai_family_'],{encoding:'utf8'})
assert.match(out,/PASS ai_family_identity/)
assert.match(out,/PASS ai_family_images/)
assert.deepEqual(out.trim().split('\n').filter(line => !line.startsWith('PASS ') && !/^\d+ passed/.test(line)),expected)
console.log('PASS AI service and data identifiers, image schema and bytes')
