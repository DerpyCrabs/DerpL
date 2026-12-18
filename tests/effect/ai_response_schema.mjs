import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const args = process.argv.slice(2)
const dir = args.find(s => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Schema } = await import(req.resolve('effect'))
const { Response } = await import(req.resolve('effect/ai'))
const id = 'a'
const metadata = { provider: { flags: [true, null, 3] } }
const usage = { inputTokens: { total: -1, uncached: 4, cacheRead: 2, cacheWrite: 5, extra: 6 },
  outputTokens: { total: 9, text: 8, reasoning: 1 } }
const response = { status: 201, headers: { 'x-a': 'value' }, extra: 1 }
const result = { type: 'tool-result', id, name: 'echo', isFailure: false, result: { text: 'a' } }
const cases = [
  { type: 'text', text: 'hello', metadata }, { type: 'reasoning', text: '' },
  ...['text','reasoning','tool-params'].flatMap(prefix => ['start','delta','end'].map(suffix =>
    ({ type: prefix + '-' + suffix, id, name: 'echo', delta: 'delta' }))),
  { type: 'tool-params-start', id, name: 'echo', providerExecuted: true },
  { type: 'tool-call', id, name: 'echo', params: [1, null] },
  { type: 'tool-call', id, name: 'echo', params: {}, providerExecuted: true },
  result, { ...result, result: null, isFailure: true, preliminary: true, providerExecuted: true },
  { ...result, modelOutput: [{ type: 'text', text: 'ok', ignore: true },
    { type: 'file', fileName: 'a', mediaType: 'text/plain', data: 'YQ==' }] },
  { ...result, modelOutput: [
    { type: 'file', mediaType: 'x', data: { _tag: 'URL', href: 'HTTPS://Example.org' } },
    { type: 'file', mediaType: 'x', data: { _tag: 'Uint8Array', base64: 'AB==' } }
  ] },
  { type: 'tool-approval-request', approvalId: 'approve', toolCallId: id },
  { type: 'file', mediaType: 'image/png', data: 'AP+A' },
  ...['', 'AB==', 'AEJ=', 'A\rA=\n='].map(data => ({ type: 'file', mediaType: '', data })),
  { type: 'source', sourceType: 'document', id, title: 'spec', fileName: 'test.pdf', mediaType: 'application/pdf' },
  ...['HTTPS://Sample.Test:443','http://EXAMPLE.test:80/./x/a/../b c?q=x y#z','https://[::1]:444/a/%2e%2e/'].map(url =>
    ({ type: 'source', sourceType: 'url', id, title: 'spec', url })),
  { type: 'response-metadata' }, { type: 'response-metadata', id, modelId: 'abc', timestamp: '2021-01-01T00:01:00.1234+01:00' },
  { type: 'response-metadata', timestamp: '2024-02-29T23:59:59.1-01:30' },
  { type: 'error', error: { _tag: 'failure', info: [false,3] } },
  ...['stop','length','content-filter','tool-calls','error','pause','other','unknown'].map(reason =>
    ({ type: 'finish', reason, usage, response })),
  { type: 'finish', reason: 'stop', usage: { inputTokens: {}, outputTokens: {} } }
]
const invalid = [
  ...['AA', 'AA=\t=', 'YQ==YQ=='].map(data => ({ type: 'file', mediaType: 'data', data })),
  { type: 'unknown' }, { type: 'text', text: 'x', metadata: null }, { type: 'text-start' },
  { type: 'tool-call', name: 'echo', id }, { type: 'tool-params-start', id, name: 'x', providerExecuted: 1 },
  { ...result, preliminary: 'yes' }, { ...result, isFailure: null }, { type: 'file', mediaType: 'x', data: '!' },
  { type: 'source', sourceType: 'url', id, title: 'doc', url: '/relative' },
  { type: 'response-metadata', timestamp: 'abc' }, { type: 'finish', usage, reason: 'mystery' },
  { type: 'finish', usage: { ...usage, outputTokens: { total: 0.25 } }, reason: 'other' },
  { type: 'finish', usage, reason: 'other', response: { status: 200, headers: { a: 1 } } }
]
const marker = '~effect/ai/Response/Part'
const constructors = [
  Response.toolApprovalRequestPart({ approvalId: 'approved', toolCallId: 't' }),
  Response.toolCallPart({ name: 'echo', params: [true], id: 't', providerExecuted: false }),
  Response.toolResultPart({ ...result, encodedResult: result.result, providerExecuted: true, preliminary: false }),
  Response.makePart('text', { text: '' }),
]
const decorated = cases.map(v => ({ ...v, metadata: { ...metadata, ext: null, test: [0, ''] }, [marker]: marker }))
const forged = cases.map(v => ({ ...v, [marker]: false }))
const inputs = [...cases, ...invalid, ...constructors, ...decorated, ...forged, { [marker]: null }].map(v => ({ ...v, ignored: true }))
const schemas = [Response.AllParts(), Response.Part(), Response.StreamPart()]
const reference = inputs.flatMap((v,i) => schemas.map((schema,j) => {
  let decoded
  try { decoded = Schema.decodeUnknownSync(schema)(v) } catch (e) {
    if (i < cases.length && j === 0) throw e
    return null
  }
  return JSON.parse(JSON.stringify(Schema.encodeSync(schema)(decoded)))
}))
const miri = args.includes('--miri')
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_response_schema']
  : ['test','libs/ai','--filter','effect_ai_response_schema','--sanitize','--target-dir','target/ai-response-schema'],
  { encoding: 'utf8', env: { ...process.env, DERP_RESPONSE_PARTS: JSON.stringify(inputs).replaceAll('"status":201,', '"status":2.01e2,') } })
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
const markers = child.stdout.split(/\r?\n/).filter(s => s === 'marked' || s === 'plain')
assert.deepEqual(markers, inputs.map(v => Response.isPart(v) ? 'marked' : 'plain'))
const trace = child.stdout.split(/\r?\n/).filter(s => s === 'null' || s.startsWith('{')).map(s => JSON.parse(s))
assert.equal(trace.length, reference.length)
for (const [i, expected] of reference.entries()) assert.deepEqual(trace[i], expected)
console.log('PASS', trace.length, 'AI response schema comparisons')
