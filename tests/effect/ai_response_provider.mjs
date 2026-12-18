// Response.test.ts:135 observes the schema output before JSON.stringify.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema } = await import(req.resolve('effect'))
const { Response, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const expected = []
for (const requiresHandler of [false, true]) {
  const tool = Tool.providerDefined({
    id: 'test.provider_search', customName: 'ProviderSearch', providerName: 'provider_search',
    success: Schema.Struct({ cursor: Schema.optional(Schema.String) }), requiresHandler
  })()
  const encode = Schema.encodeUnknownEffect(Response.AllParts(Toolkit.make(tool)))
  if (!requiresHandler) {
    const part = Response.makePart('tool-result', {
      id: 'tool-123', name: tool.name, isFailure: false, preliminary: false, providerExecuted: true,
      result: { cursor: undefined }, encodedResult: { cursor: undefined }
    })
    for (const key of ['result', 'encodedResult']) {
      await assert.rejects(Effect.runPromise(encode({ ...part, [key]: { cursor: null } })),
        error => error.message.includes(`["${key}"]["cursor"]`))
    }
  }
  for (const cursor of [undefined, 'next']) {
    const row = []
    for (const providerExecuted of [true, false]) {
      const part = Response.makePart('tool-result', {
        id: 'tool-123', name: tool.name, isFailure: false, preliminary: false, providerExecuted,
        result: { cursor }, encodedResult: { cursor: requiresHandler ? cursor ?? null : cursor }
      })
      assert.deepEqual(part.result, { cursor })
      const encoded = await Effect.runPromise(encode(part))
      assert.ok(Object.hasOwn(encoded.result, 'cursor'))
      assert.deepEqual(encoded.result, { cursor: requiresHandler ? cursor ?? null : cursor })
      assert.deepEqual(part.result, { cursor })
      const wire = JSON.parse(JSON.stringify(encoded))
      if (providerExecuted) row.push(encoded.result.cursor === undefined)
      row.push(wire)
      const changed = await Effect.runPromise(encode({ ...part, encodedResult: { cursor: 'old' } }))
      assert.deepEqual(changed, encoded)
    }
    expected.push(row)
  }
}
const cmd = args.includes('--miri') ? ['miri', '--test', 'libs/ai/derp.toml']
  : ['test', 'libs/ai', '--sanitize', '--target-dir', 'target/ai-response-provider']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd, '--filter', 'upstream_response_provider'], { encoding: 'utf8' })
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout, /^PASS upstream_response_provider$/m)
assert.match(child.stdout, /^PASS upstream_response_provider_null$/m)
const actual = child.stdout.split(/\r?\n/).filter(s => s.startsWith('[')).map(s => JSON.parse(s))
assert.deepEqual(actual, expected)
console.log('PASS AI provider result projections and eight encoded response parts')
