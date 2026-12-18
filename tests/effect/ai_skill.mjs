// Genuine Effect Skill codec and SKILL.md encoders. No network or local user skills.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Schema, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { Skill, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const codec = Schema.toCodecJson(Skill.Skill)
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownSync(codec)
const utf8 = new TextEncoder()
const cases = []
const expected = []
const icon = new Uint8Array([137, 80, 78, 71, 0, 255])
const defaults = { description: 'Managed test instructions', name: 'managed-test' }
const frontmatter = { ...defaults, metadata: { owner: 'demo', version: '2' }, license: 'MIT',
  compatibility: 'Hosted', 'allowed-tools': 'Read Search', flag: true, 'x:test': ['hello', null, { x: 1 }] }
for (const value of [
  "---\nname: read\ndescription: 'It''s a  \n  # quoted value\n\n  with paragraphs.' # end\nlicense: MIT\n---\nOK",
  '---\r\nname: read\r\ndescription: "This\\\r\n  Works\\   \r\n  Well"\r\n---\r\nOK',
  '---\nname: read\ndescription: "Show\\nlines \n    and  \n\n\n  blanks"\n---',
  '---\nname: read\ndescription: read\nitems: ["joined\\\n  word", { author: \'A\n  B\' }, "a\\\\\n  b"]\n---',
  '---\nname: read\ndescription: read\nitems:\n  - "first\n    # still quoted"\n  - \'can\'\'t\n    stop\'\n---',
  '---\nname: read\ndescription: "bad\nindentation"\n---',
  '---\nname: read\ndescription: "invalid\n  tail" text\n---',
  '---\nname: read\ndescription: "unfinished\n  value\n---',
  '---\nname: managed-test\ndescription: Managed test instructions\n---\n\nFollow the managed test.\n',
  '---\nname: external-test\ndescription: External test instructions\ndisable-model-invocation: true\n---\n\nFollow the external test.\n',
  '\ufeff---\r\n# Comment\r\nname: managed-test\r\ndescription: "Quoted: #test"\r\n--- \t\r\n\r\n\r\nKeep this.\r\n',
  "---\nname: one\ndescription: 'It''s a demo' # note\nmetadata:\n  owner: user\n  name: example\n---\ntext",
  '---\nname: one\ndescription: |-\n  Use this\n  for testing.\nlicense: MIT\n---',
  '---\nname: two\ndescription: >\n  Use this\n  for testing.\nallowed-tools: Read\n---\n',
  '---\nname: three\ndescription: |\n  First\n  Second\n---\n\n',
  '---\nname: three\ndescription: >-\n  First\n  Second\n\n  Third\n---\n\n',
  '---\nname: one\ndescription: test\nnested:\n  flags:\n    - true\n    - null\n    - 4\n  service: https://example.invalid\n---\n\n',
  '---\n' + JSON.stringify(frontmatter) + '\n---\n\nTest',
  Skill.toFiles(Skill.make({ frontmatter, instructions: 'Run the test.' }))['SKILL.md'],
  '---\nname: read\ndescription: Help with\n  reading data.\n\n  Supports markdown.\nlicense: MIT\n---\nRead',
  '---\nname: go\ndescription: Test\nmetadata: { owner: team, version: "2" }\ntags: [read, write]\n---',
  '---\nname: go\ndescription: Test\nflag: tRuE\nmore: { flags: [true, null, 2], text: "a, b" }\n---',
  '---\nname: go\ndescription: Test\nmetadata: { version: 3 }\n---',
  '---\nname: go\ndescription: Test\ntags: [a, b\n---',
  '---\nname: read\ndescription: Read files\nvalues: [0x2a, 0o52, .5, +2., -01, -.25e2, 1.0, -0, 0o89]\n---',
  '---\nname: read\ndescription: Read files\nvalues: [.inf, -.Inf, +.INF, .nan, .NaN, .NAN, 1e500, .Nan]\n---',
  '---\nname: read\ndescription: .nan\n---',
  '---\nname: read\ndescription: Read files\nmetadata: {version: 0x11}\n---',
  '---\nname: read\ndescription: "Read\\x20files\\U0001F30E\\_ok"\nescapes: "\\0\\a\\v\\e\\N\\L\\P"\n---',
  '---\nname: read\ndescription: "wrong\\U00110000"\n---',
  '---\nname: read\ndescription: "wrong\\xzz"\n---',
  '---\nname: read\ndescription: Read files\nmetadata: {\n  owner: team, # owner\n  version: "2",\n}\n---',
  '---\n{ name: read, description: Read files,\n  modes: [sync, async, { tags: [a, b] }] }\n---',
  '---\nname: read\ndescription: Read files\nmodes:\n- name: sync\n  default: true\n- name: async\n  default: false\nlicense: MIT\n---',
  '---\nname: read\ndescription: Read files\nmodes:\n  - - sync\n    - async\n  - - other\nlicense: MIT\n---',
  '---\nname: read\ndescription: Read files\n"10": ten\n"2": two\nextra: {"10": ten, "02": leading, "2": two, "0": zero}\n---',
  'No header', '---\nname: one\ndescription: test\n', '---\nname: test\nname: again\ndescription: test\n---\n\n',
  '---\nname: one\ndescription: "unfinished\n---', '---\nname: one\ndescription: true\n---',
  '---\nname: one\ndescription: test\nmetadata:\n  version: 2\n---',
]) cases.push({ value, binary: cases.length % 2 === 0 })
for (const data of [frontmatter, defaults, { ...defaults, metadata: { '': '', owner: 'demo' },
  '4294967294': true, '4294967295': 5, '00': false, '0': [null, 1.25, { '2': 'a', '10': false }] },
  { ...defaults, description: ' ', compatibility: ' ', license: '', 'allowed-tools': '' },
  { ...defaults, name: false }, { ...defaults, description: {} }, { ...defaults, metadata: [] },
  { ...defaults, compatibility: 1 }, { ...defaults, metadata: { a: null } }, { ...defaults, name: '1' }, { ...defaults, name: 'a'.repeat(64) },
  { ...defaults, description: '\u{1f30e}'.repeat(512) }, { ...defaults, compatibility: '\u{1f30e}'.repeat(250) },
  ...['', 'a--b', '-a', 'a-', 'Read', 'folder.tool', 'a'.repeat(65)].map((name) => ({ ...defaults, name })),
  { name: 'test' }, { ...defaults, description: '' }, { ...defaults, description: '\u{1f30e}'.repeat(512) + 'x' },
  { ...defaults, compatibility: '' }, { ...defaults, compatibility: '\u{1f30e}'.repeat(251) },
  { ...defaults, metadata: { owner: false } }, { ...defaults, license: null }, { ...defaults, 'allowed-tools': ['one'] },
]) cases.push({ make: true, value: JSON.stringify(data) })
for (const path of ['', '/root', '.', 'a/.', '../x', 'a/../x', 'test//a', 'test/', 'x\\file', 'A:/bad', 'c:relative', 'SKILL.md', 'nested/SKILL.md'])
  cases.push({ make: true, value: JSON.stringify(defaults), path })

const fields = []
const decodeFrontmatter = Schema.decodeUnknownSync(Skill.Frontmatter)
for (const { value, path, make, binary } of cases) {
  if (make) {
    try { fields.push(decodeFrontmatter(JSON.parse(value))) }
    catch { fields.push(null) }
  }
  const files = { [path ?? 'references/notes.md']: 'Supporting notes.\n', 'assets/icon.png': icon }
  let skill
  if (make) {
    try { skill = Skill.make({ frontmatter: JSON.parse(value), instructions: 'Instructions\n', files }) }
    catch { expected.push({ skill: null }); continue }
  } else {
    const result = await Effect.runPromise(Effect.result(Skill.fromFiles({ 'SKILL.md': binary ? utf8.encode(value) : value, ...files })))
    if (result._tag === 'Failure') { expected.push({ skill: null }); continue }
    skill = result.success
  }
  const wire = encode(skill)
  const exported = Skill.toFiles(decode(wire))
  assert.deepEqual(exported['assets/icon.png'], icon)
  const parsed = await Effect.runPromise(Skill.fromFiles(exported))
  expected.push({ skill: wire, markdown: exported['SKILL.md'], parsed: encode(parsed) })
}
for (const files of [{}, { 'SKILL.md': Uint8Array.of(255, 0) }])
  assert.equal((await Effect.runPromise(Effect.result(Skill.fromFiles(files))))._tag, 'Failure')
// A merged skill catalog may replace a previously service-dependent tool
// with a client declaration, or supply an entirely new server handler.
const skill = Skill.make({ frontmatter: { name: 'activate', description: 'Activate a skill' }, instructions: 'Use the skill.' })
const missing = Context.Service('missing')
const factor = Context.Service('factor')
const read = Context.Service('read')
const write = Context.Service('write')
const code = Context.Service('code')
const shifted = (key, service, sign) => Schema.Struct({ [key]: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: input => Effect.map(service, offset => input[key] + sign * offset),
    encode: value => Effect.map(service, offset => ({ [key]: value - sign * offset })),
  })))
const action = Tool.make(skill.frontmatter.name, {
  description: skill.frontmatter.description, parameters: shifted('x', read, 1),
  success: shifted('total', write, -1), failure: shifted('code', code, -1), failureMode: 'return',
}).addDependency(factor)
const first = Toolkit.make(Tool.make('activate').addDependency(missing), Tool.make('display').addDependency(missing))
const preview = Tool.dynamic('preview', { execution: 'client', parameters: { type: 'string' }, success: Schema.Boolean })
const display = Tool.make('display', { execution: 'client' })
  .setParameters(Schema.Struct({ x: Schema.Int })).setSuccess(Schema.Boolean).setFailure(Schema.Int)
const merged = Toolkit.merge(first, Toolkit.make(preview, display, action))
assert.equal(Tool.isClientExecuted(first.tools.display), false)
const handlers = await Effect.runPromise(merged.toHandlers({
  activate: (n, ctx) => Effect.gen(function* () {
    if (n === 12) return yield* Effect.fail(n)
    yield* ctx.preliminary(n)
    return n * (yield* factor)
  }),
}))
const bound = await Effect.runPromise(Effect.provide(merged, handlers))
const actions = Object.values(bound.tools).map(tool => [tool.name, Tool.isClientExecuted(tool),
  handlers.mapUnsafe.has(tool.id), !Tool.isClientExecuted(tool), tool.jsonSchema !== undefined, Tool.getDescription(tool) ?? ''])
const services = Context.make(read, 10).pipe(Context.add(write, 100), Context.add(code, 200), Context.add(factor, 3))
for (const x of [1, 2]) {
  const values = await Effect.runPromise(Effect.gen(function* () {
    return yield* Stream.runCollect(yield* bound.handle('activate', { x }, 'id'))
  }).pipe(Effect.provide(services)))
  for (const item of values) actions.push([item.preliminary, item.isFailure, item.encodedResult])
}
const miri = args.includes('--miri')
const target = miri ? 'target/ai-skill-miri' : 'target/ai-skill-asan'
const child = spawn(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_skill']
  : ['test', 'libs/ai', '--filter', 'effect_ai_skill', '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_AI_SKILLS: JSON.stringify(cases), DERP_TARGET_DIR: target },
})
let output = ''
for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
const [status] = await once(child, 'close')
assert.equal(status, 0, output)
for (const test of ['files', 'tool', 'validation', 'records']) assert.ok(output.includes('PASS effect_ai_skill_' + test), output)
const rows = output.split('\n')
assert.deepEqual(rows.filter(line => line.startsWith('{"frontmatter"')).map(line => JSON.parse(line).frontmatter), fields)
assert.deepEqual(JSON.parse(rows.find(line => line.startsWith('{"actions"'))).actions, actions)
const actual = output.split('\n').filter((s) => s.startsWith('{"skill"')).map((line) => JSON.parse(line))
assert.equal(actual.length, expected.length)
for (let i = 0; i < actual.length; i++) assert.deepEqual(actual[i], expected[i], 'Case ' + i)
const valid = expected.filter((item) => item.skill !== null).length
assert.ok(valid > 10)
console.log('PASS', cases.length, 'Skill cases,', valid, 'file and JSON round trips,', fields.length, 'frontmatter checks and merged client/server handlers')
