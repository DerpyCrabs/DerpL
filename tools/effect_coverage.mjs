// Inventory of the reference API. A source location is evidence of a candidate
// implementation only. Behavioural review and executed scenarios are separate.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = resolve(process.argv[2] ?? 'node_modules')
const require = createRequire(resolve(dir, '../package.json'))
const ts = require(process.env.TYPESCRIPT || 'typescript')
const read = file => readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
const hash = text => createHash('sha256').update(text).digest('hex')
const files = {}
const inventory = new Map()
const claims = json(resolve(root, 'tests/effect_coverage.json'))
const versions = { effect: '4.2.1', '@effect/ai-openai': '4.2.1', '@effect/ai-anthropic': '4.2.1', '@effect/ai-google': '0.16.0' }
const modules = new Map()
for (const [pkg, version] of Object.entries(versions)) {
  const local = resolve(dir, pkg)
  const base = existsSync(local) ? local : resolve(root, 'target/effect-reference', pkg.split('/').at(-1))
  const meta = json(resolve(base, 'package.json'))
  if (meta.name !== pkg || meta.version !== version) throw Error(`expected ${pkg}@${version}, got ${meta.name}@${meta.version}`)
  const src = resolve(base, 'src')
  const add = name => modules.set(pkg + '/' + name, resolve(src, name + '.ts'))
  function folder(name, include = () => true) {
    for (const f of readdirSync(resolve(src, name)).sort()) {
      if (f.endsWith('.ts') && f !== 'index.ts' && include(f)) add((name ? name + '/' : '') + f.slice(0, -3))
    }
  }
  if (pkg !== 'effect') {
    folder('', f => !/^(Generated|OpenAiClientGenerated|OpenAiWorkloadIdentity|AnthropicWorkloadIdentity)\.ts$/.test(f))
    continue
  }
  for (const name of [
    'Effect', 'Context', 'Layer', 'LayerMap', 'LayerRef', 'Scope', 'ScopedRef', 'Resource', 'Exit', 'Cause',
    'Stream', 'Sink', 'Channel', 'Queue', 'PubSub', 'Deferred', 'Semaphore', 'PartitionedSemaphore', 'Latch',
    'Fiber', 'FiberHandle', 'FiberSet', 'FiberMap', 'Scheduler', 'Request', 'RequestResolver', 'Cache',
    'ScopedCache', 'Pool', 'RcMap', 'RcRef', 'Schedule', 'ExecutionPlan', 'Tracer', 'Metric', 'Logger',
    'persistence/PersistedQueue', 'persistence/PersistedCache', 'persistence/Persistence',
    'persistence/Persistable', 'persistence/RateLimiter', 'persistence/CircuitBreaker'
  ]) add(name)
  folder('', f => f.startsWith('Tx'))
  for (const area of ['workflow', 'rpc', 'sql', 'observability']) folder(area)
  folder('http-api', f => !/^HttpApi(Scalar|Swagger)\.ts$/.test(f))
  folder('ai', f => !/^(Mcp|AgUi|WorkloadIdentity)/.test(f))
}

const program = ts.createProgram([...modules.values()], {
  noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext
})
const checker = program.getTypeChecker()
for (const [name, path] of modules) {
  const file = program.getSourceFile(path)
  if (!file || file.parseDiagnostics.length) throw Error(`cannot parse ${path}`)
  const symbol = checker.getSymbolAtLocation(file)
  if (!symbol) throw Error(`not a module: ${path}`)
  files[name] = hash(file.text)
  const record = (key, node, kind) => {
    const id = name + '#' + key
    const location = file.getLineAndCharacterOfPosition(node.getStart(file))
    const entry = inventory.get(id) ?? { kind: [], lines: [] }
    entry.kind.push(kind)
    entry.lines.push(location.line + 1)
    inventory.set(id, entry)
  }
  const members = (owner, list) => {
    for (const member of list) {
      if (!member.name || ts.isPrivateIdentifier(member.name) ||
          ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue
      const key = owner + '.' + member.name.getText(file)
      record(key, member, ts.SyntaxKind[member.kind])
      if (member.type && ts.isTypeLiteralNode(member.type)) members(key, member.type.members)
    }
  }
  for (const item of checker.getExportsOfModule(symbol)) {
    const key = item.getName()
    for (const d of item.getDeclarations() ?? []) {
      if (d.getSourceFile() !== file) continue
      record(key, d, ts.SyntaxKind[d.kind])
      if (ts.isInterfaceDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d)) members(key, d.members)
      if (d.type && ts.isTypeLiteralNode(d.type)) members(key, d.type.members)
      // Context.Service classes declare methods in the service shape.
      if (ts.isClassDeclaration(d)) {
        for (const clause of d.heritageClauses ?? []) for (const t of clause.types) {
          let expr = t
          while (expr) {
            for (const arg of expr.typeArguments ?? []) if (ts.isTypeLiteralNode(arg)) members(key, arg.members)
            expr = expr.expression
          }
        }
      }
    }
  }
}

const checks = new Set()
for (const claim of claims) {
  if (!Array.isArray(claim.api) || !claim.api.length) throw Error('missing reference names')
  if (!['partial', 'verified', 'constraint'].includes(claim.state) || !claim.behavior || !claim.evidence?.length)
    throw Error('missing status, behaviour or evidence')
  for (const location of claim.evidence) {
    const [file, text] = location.split('#')
    if (!text || !read(resolve(root, file)).includes(text)) throw Error('stale evidence ' + location)
  }
  if (claim.state !== 'partial' || claim.verify) {
    const script = claim.state === 'constraint' ? claim.reproducer : claim.verify
    if (!/^tests\/effect\/[a-z_]+\.mjs$/.test(script) || !existsSync(resolve(root, script)))
      throw Error('missing executable comparison or constraint reproducer')
    if (!claim.evidence.some(location => {
      const [path, name] = location.split('#')
      return path.endsWith('.derp') && name.startsWith('fn ') && read(resolve(root, path)).includes('@test\n' + name)
    })) throw Error('missing DerpL test')
    checks.add(script)
  }
  for (const key of claim.api) {
    const entry = inventory.get(key)
    if (!entry || entry.claim) throw Error('unknown or duplicate reference ' + key)
    entry.claim = claim
  }
}
const rerun = process.argv.includes('--verify') || process.argv.includes('--strict')
if (rerun) for (const script of checks) {
  execFileSync(process.execPath, [script, dir], { cwd: root, stdio: 'inherit' })
}
const counts = { open: 0, partial: 0, verified: 0, constraint: 0 }
for (const entry of inventory.values()) counts[entry.claim?.state ?? 'open']++
const out = resolve(root, 'target/effect-coverage.json')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify({ versions, files, checksRun: rerun ? [...checks] : [], counts, api: Object.fromEntries([...inventory].sort(([a],[b]) => a.localeCompare(b))) }, null, 2) + '\n')
console.log(modules.size, 'source modules;', inventory.size, 'public declarations and members', counts)
console.log(out)
if (process.argv.includes('--strict') && (counts.partial || counts.open)) process.exitCode = 1
