import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, ByteSize } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const data = [[239], [], [187, 191, 65, 240, 159], [152], [129, 224, 159, 66, 237], [160, 128, 226, 130]]
const decoded = S.decodeText(S.fromArray(data.map(x => new Uint8Array(x))))
const decode = (await run(S.runCollect(S.encodeText(decoded)))).map(x => '/' + Buffer.from(x).toString('hex')).join('')
const lines = (await run(S.runCollect(S.splitLines(S.make('ab\r', '', '\nc\n\rd', 'e\r\nlast'))))).join('/') + '/'
const encoded = S.encodeText(S.make('ab', '', 'ab', 'ignored'))
const limited = S.limitBytes(encoded, ByteSize.bytes(2), () => S.encodeText(S.make('fallback')))
const bytes = Buffer.from(await run(S.mkUint8Array(limited))).toString()
assert.equal(bytes, Buffer.from(await run(S.mkArrayBuffer(limited))).toString())
assert.equal(bytes, await run(S.mkString(S.decodeText(limited))))
const traces = { decode, lines, bytes }
console.log('Stream UTF-8 boundaries, CRLF and byte limits', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_TEXT_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_text.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_decode_chunks', 'stream_strict_offset', 'stream_lines', 'stream_limit_collect',
  'stream_collection_errors']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
