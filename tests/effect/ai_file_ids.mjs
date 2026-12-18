import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
for (const name of ['effect', '@effect/ai-openai']) assert.equal(req(resolve(modules,name,'package.json')).version, '4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { LanguageModel } = await import(req.resolve('effect/ai'))
const { OpenAiLanguageModel, OpenAiClient } = await import(req.resolve('@effect/ai-openai'))
const file = (mediaType, data, fileName) => ({ type: 'file', mediaType, data, fileName })
const pdf = 'application/pdf'
const prompt = [{ role: 'user', content: [
  file('image/png', 'file-A'), file(pdf, 'assistant-X', 'skip.pdf'),
  file('image/*', 'AQID'), file(pdf, 'AQID'),
  file('image/png', 'data:image/png;base64,AQID'), file(pdf, 'HTTPS://files.test/raw'),
  file('image/png', new Uint8Array([97,98,99])), file(pdf, new URL('https://files.test/object'))
] }]
const project = request => {
  assert.ok(!('fileIdPrefixes' in request))
  return JSON.parse(JSON.stringify([request.service_tier, request.input[0].content]))
}
const expected = []
// Capture the real encoder output at the transport boundary.
const client = { createResponse(request) { expected.push(project(request)); return Effect.fail('captured') } }
for (const fileIdPrefixes of [['file-', 'assistant-', 'YW', 'https://'], undefined, ['']]) {
  const language = await Effect.runPromise(OpenAiLanguageModel.make({
    model: 'gpt-4.1', config: { fileIdPrefixes, service_tier: 'experimental-tier' }
  }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client)))
  await Effect.runPromise(Effect.exit(LanguageModel.generateText({ prompt }).pipe(
    Effect.provideService(LanguageModel.LanguageModel, language))))
}
assert.equal(expected.length, 3)
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/ai','--filter','effect_openai_file_ids'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
assert.match(output, /^PASS effect_openai_file_ids$/m)
assert.deepEqual(output.split('\n').filter(line => line.startsWith('{')).map(line => project(JSON.parse(line))), expected)
console.log('PASS OpenAI string file IDs, bytes, URLs, service tier and two history formats (24 parts)')
