import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, Schema, Layer, Context } = await import(req.resolve('effect'))
const { RpcSerialization: S, RpcMessage } = await import(req.resolve('effect/rpc'))
const layers = {
  json: S.layerJson, lines: S.layerNdjson,
  zero: S.layerNdjsonWith({ maxBufferSize: 0 }), four: S.layerNdjsonWith({ maxBufferSize: 4 }),
  unbounded: S.layerNdjsonWith({ maxBufferSize: 'unbounded' }),
  rpc: S.layerJsonRpc(), strict: S.layerJsonRpc({ strict: true }),
  disabled: S.layerJsonRpc({ controlMessages: false, contentType: 'application/example+json' }),
  ndLimited: S.layerNdJsonRpc({ maxBufferSize: 24 }),
  ndRpc: S.layerNdJsonRpc(), ndStrict: S.layerNdJsonRpc({ strict: true }),
  ndDisabled: S.layerNdJsonRpc({ controlMessages: false, contentType: 'application/example+json' })
}
const services = new Map()
for (const [label, layer] of Object.entries(layers)) {
  const service = Effect.runSync(Effect.scoped(Effect.map(Layer.build(layer), ctx => Context.get(ctx, S.RpcSerialization))))
  services.set(label, service)
}

function diagnostic(e) {
  if (e instanceof SyntaxError) return 'SyntaxError'
  if (e instanceof S.MaxBufferSizeExceeded) return [e._tag, e.maxBufferSize, e.message]
  if (e instanceof S.NdjsonDecodeError) assert.ok(e.cause instanceof SyntaxError)
  else assert.ok(e instanceof S.JsonRpcDecodeError)
  return e._tag
}

function typed(request, kind) {
  const requestId = RpcMessage.RequestId(request.id)
  const value = request.payload, defect = { reason: 'gone' }
  switch (kind) {
    case 0: return { _tag: 'Chunk', requestId, values: [value, value + 1] }
    case 1: return { _tag: 'Exit', requestId, exit: { _tag: 'Success', value: value + 1 } }
    case 2: return RpcMessage.ResponseExitDieEncoded({ requestId, encodedDefect: defect })
    case 3: return RpcMessage.ResponseDefectEncoded(defect)
    case 4: return { _tag: 'Exit', requestId, exit: { _tag: 'Failure', cause: [
      { _tag: 'Fail', error: value }, { _tag: 'Die', defect }, { _tag: 'Interrupt', fiberId: null }
    ] } }
    default: throw new Error('unknown message kind')
  }
}

// Compare frame boundaries and the JSON values. DerpL preserves original
// numeric lexemes, including exponents, inside arbitrary payloads.
function frames(service, wire) {
  if (wire == null) return null
  if (!service.includesFraming) return [JSON.parse(wire)]
  assert.ok(wire.endsWith('\n'))
  return wire.slice(0, -1).split('\n').map(line => JSON.parse(line))
}

const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/http_api', '--filter', 'rpc_serialization_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 90000 })
for (const test of ['native', 'json_rpc', 'packets', 'upstream_own_fields']) assert.ok(output.includes('PASS rpc_serialization_' + test))
let service, parser, reporting, active, name, count = 0
let prototypeCases = 0
const errors = [], seen = new Set()
for (const line of output.split('\n')) {
  if (!line.startsWith('["')) continue
  const [op, input, ...got] = JSON.parse(line)
  const context = name + ' ' + line
  if (op === 'prototype') {
    const source = got.shift()
    const invalid = !Object.hasOwn(source, 'result')
    const failures = []
    const reader = S.jsonRpc().makeUnsafe(invalid ? { onDecodeError: e => failures.push(e) } : undefined)
    const wire = JSON.stringify(source)
    const entry = Object.entries(input)[0]
    if (entry) {
      assert.ok(['method', 'chunk', 'error'].includes(entry[0]))
      assert.ok(!Object.hasOwn(Object.prototype, entry[0]))
    }
    let messages
    try {
      if (entry) Object.defineProperty(Object.prototype, entry[0], { configurable: true, value: entry[1] })
      messages = reader.decode(wire)
    } finally {
      if (entry) delete Object.prototype[entry[0]]
    }
    assert.deepEqual(got, [messages, failures.length], context)
    if (invalid) assert.ok(failures[0] instanceof S.JsonRpcDecodeError)
    prototypeCases++
  } else if (op === 'setup') {
    name = input
    seen.add(name)
    service = services.get(name)
    const codec = service.codecFor(Schema.Number)
    const encoded = Schema.encodeSync(codec)(73)
    assert.deepEqual(got, [service.contentType, service.includesFraming, service.supportsControlMessages !== false,
      encoded, Schema.decodeUnknownSync(codec)(encoded)], context)
    parser = service.makeUnsafe()
    active = parser
    reporting = service.makeUnsafe({ onDecodeError: e => errors.push(diagnostic(e)) })
  } else if (op === 'request') {
    const message = {
      _tag: 'Request', tag: 'Run', id: RpcMessage.RequestId(input === 'call' ? -1.25 : 'a"b'),
      headers: [['accept', 'json'], ['accept', 'text']], traceId: 'trace', spanId: 'span', sampled: false, payload: 42,
      ...(input === 'discard' ? { discard: true } : input === 'notify' ? { isNotification: true } : {})
    }
    assert.deepEqual(frames(service, got[0]), frames(service, parser.encode(message)), context)
  } else if (op === 'send' || op === 'typed') {
    const message = op === 'typed' ? typed(parser.decode(got.shift())[0], input) : input
    assert.deepEqual(frames(service, got[0]), frames(service, active.encode(message)), context)
  } else {
    assert.ok(op === 'read' || op === 'report')
    const report = op === 'report'
    const bytes = typeof input === 'string' ? input : Uint8Array.from(input)
    const expected = []
    errors.length = 0
    let failure
    active = report ? reporting : parser
    try { expected.push(...active.decode(bytes)) }
    catch (e) { failure = diagnostic(e) }
    if (report) expected.push(['errors', ...errors])
    if (failure) expected.push(failure)
    assert.deepEqual(got, JSON.parse(JSON.stringify(expected)), context)
  }
  count++
}
assert.deepEqual(seen, new Set(services.keys()))
assert.equal(prototypeCases, 6)
assert.ok(count > 300)
console.log('PASS RPC serialization and message codecs', count, 'operations across', seen.size, 'layer configurations')
