import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Channel: C, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const env = { ...process.env }
const encode = chunks => chunks.map(x => '/' + Buffer.from(x).toString('hex')).join('') + '|'
const fnv = text => Buffer.from(text).reduce((h, b) => BigInt.asUintN(64, (h ^ BigInt(b)) * 1099511628211n),
  14695981039346656037n).toString(16)
const units = [0xfeff, 65, 0xd83d, 0xde01, 0xd800, 66, 0xdc00, 0xfeff, 0xd801]
let trace = ''
for (const encoding of ['utf-16', 'UTF-16BE']) {
  const little = encoding === 'utf-16'
  const bytes = Uint8Array.from([...units.flatMap(w => little ? [w, w >>> 8] : [w >>> 8, w]), 0x7f])
  for (let split = 0; split <= bytes.length; split++) {
    const source = S.make(bytes.slice(0, split), new Uint8Array(0), bytes.slice(split))
    for (const ignoreBOM of [false, true]) {
      const flow = ignoreBOM
        ? S.pipeThroughChannel(source, C.decodeText(encoding, { ignoreBOM }))
        : S.decodeText(source, { encoding })
      trace += encode(await run(S.runCollect(flow)))
    }
    const strict = S.pipeThroughChannel(source, C.decodeText(encoding, { fatal: true }))
    assert(Exit.isFailure(await E.runPromiseExit(S.runCollect(strict))))
  }
}
env.DERP_UTF16 = fnv(trace)
const all = Uint8Array.from({ length: 256 }, (_, i) => i)
trace = ''
for (const encoding of [' Windows-1251 ', 'ASCII', 'iso-8859-1', 'x-user-defined']) {
  trace += encode(await run(S.runCollect(S.decodeText(S.make(all), { encoding }))))
}
env.DERP_SINGLE_BYTE = fnv(trace)
console.log('Stream and Channel TextDecoder split windows', env.DERP_UTF16, env.DERP_SINGLE_BYTE)
const native = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/stream_encodings.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_utf16_windows', 'stream_text_labels', 'stream_utf16_terminal']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
