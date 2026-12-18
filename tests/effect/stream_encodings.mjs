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
trace = ''
for (const encoding of ["csibm866","latin2","latin3","latin4","iso_8859-5:1988","iso_8859-6:1987","sun_eu_greek","visual","logical","latin6","iso885913","iso885914","l9","iso-8859-16","koi8_r","koi8-ru","x-mac-roman","tis-620","x-cp1250","x-cp1251","x-cp1252","x-cp1253","x-cp1254","x-cp1255","x-cp1256","x-cp1257","x-cp1258","x-mac-ukrainian","x-user-defined"]) {
  const input = S.make(all.slice(0,128),all.slice(128,173),all.slice(173))
  trace += encode(await run(S.runCollect(S.decodeText(input, { encoding }))))
}
env.DERP_CODE_PAGES = fnv(trace)
const strictPage = S.pipeThroughChannel(S.make(Uint8Array.of(65,165,66)), C.decodeText(' L3 ',{fatal:true}))
assert(Exit.isFailure(await E.runPromiseExit(S.runCollect(strictPage))))
// Replay every two-way split including an intervening empty owner.
// Compare the encoded output too, so both empty strings and flush boundaries count.
trace = ''
for (const [encoding, hex] of [
  [' gb2312 ', '804181408130813081308141448130ff4142fe39fe39d6d08130'],
  ['GB18030', 'a8bc8135f4378431a4378431a53090308130e3329a35fe39fe39813081'],
  ['Big5-HKSCS', '4180a440a4a4817f8181a1fffa40c6a1a1'],
  ['windows-31j', '1a1c7f5c7e82a0b6817f81ad81fdf040fcfc82'],
  ['windows-949', '41818eb0a1a141a1ffc7d1b1dbfe'],
  ['x-euc-jp', '808ea68ee0a4a28fa2af8fa14142438fa1a18fa1'],
  ['CSISO2022JP', '411b2442242224241b284a5c7e1b2849215f1b2842411b2442211b2842411b28421b2842411b285841421b24'],
  ['utf-8', 'efbbbf41e09f4181f09f9881eda080e282']
]) {
  const bytes = Buffer.from(hex, 'hex')
  for (let split = 0; split <= bytes.length; split++) {
    const source = S.make(bytes.subarray(0, split), new Uint8Array(), bytes.subarray(split))
    trace += encode(await run(S.runCollect(S.encodeText(S.decodeText(source, { encoding })))))
  }
}
env.DERP_LEGACY = fnv(trace)
let short = ''
for (const [encoding, prefix, suffix] of [
  ['gb18030', '813081', '41'], ['gbk', '8130', '41'], ['gb18030', '813081', '0041'],
  ['gbk', '813081', '4141'], ['gb18030', '813081', '004141'], ['gbk', '903081', '30'],
  ['euc-jp', '8fa1', '41'], ['euc-jp', '8fa1', 'ff'], ['iso-2022-jp', '1b2428', '3031']
]) {
  const bytes = [prefix, '', suffix].map(hex => Buffer.from(hex, 'hex'))
  const stream = await E.runPromiseExit(S.runCollect(S.decodeText(S.make(...bytes), { encoding })))
  const seen = []
  const channel = C.pipeTo(C.succeed(bytes), C.decodeText(encoding))
  const exit = await E.runPromiseExit(C.runForEach(channel, batch => E.sync(() => seen.push(batch))))
  assert.equal(exit._tag, stream._tag)
  if (Exit.isFailure(stream)) {
    assert.equal(stream.cause.reasons[0].defect.code, 'ERR_ENCODING_INVALID_ENCODED_DATA')
    assert.deepEqual(seen, [])
    short += '!'
  } else {
    assert.deepEqual(seen, [stream.value])
    short += encode(stream.value)
  }
}
env.DERP_TEXT_SHORT = short
const input = [
  [Uint8Array.of(65, 144), Uint8Array.of(48), new Uint8Array(), Uint8Array.of(129)],
  [Uint8Array.of(48, 66), Uint8Array.of(129)]
]
let reads = 0
const batches = []
const source = C.tap(C.fromArray(input), () => E.sync(() => { reads++ }))
const decoded = C.pipeTo(C.concat(source, C.end(19)), C.decodeText('gb18030'))
const end = await run(C.runDrain(C.tap(C.pipeTo(decoded, C.encodeText()), batch => E.gen(function* () {
  const before = reads
  yield* E.yieldNow
  assert.equal(reads, before)
  batches.push(batch)
}))))
assert.equal(end, 19)
assert.deepEqual(batches.map(batch => batch.length), [4, 2, 1])
env.DERP_TEXT_BATCH = fnv(batches.map(encode).join(''))

for (const tail of [C.fail(13), C.end(1), C.succeed([Uint8Array.of(48, 66), Uint8Array.of(129, 48),
  Uint8Array.of(33), Buffer.from('unread')])]) {
  const source = C.concat(C.succeed([Uint8Array.of(65, 144, 48, 129)]), tail)
  const strict = C.pipeTo(source, C.decodeText('gbk', { fatal: true }))
  const seen = []
  const exit = await E.runPromiseExit(C.runForEach(strict, batch => E.sync(() => { seen.push(batch) })))
  assert(Exit.isFailure(exit))
  assert.deepEqual(seen, [['A']])
}
const strings = ['\ufeff', '', '\ud83d', '\ude01\udc00']
const independent = await run(C.runCollect(C.pipeTo(C.succeed(strings), C.encodeText())))
assert.deepEqual(independent, [await run(S.runCollect(S.encodeText(S.fromArray(strings))))])
env.DERP_TEXT_INDEPENDENT = fnv(encode(independent[0]))
console.log('Stream and Channel TextDecoder split windows and batch pressure', env.DERP_UTF16,
  env.DERP_SINGLE_BYTE, env.DERP_CODE_PAGES, env.DERP_LEGACY, env.DERP_TEXT_BATCH, env.DERP_TEXT_INDEPENDENT)
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ? ['miri','--test','tests/pass/stream_encodings.derp'] : ['test', 'tests/pass/stream_encodings.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_utf16_windows', 'stream_text_labels', 'stream_utf16_terminal', 'stream_code_pages',
  'stream_legacy_windows', 'channel_text_short', 'channel_text_pressure', 'channel_text_failure', 'channel_text_independent']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
