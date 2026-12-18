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
const review = resolve(root, 'tests/effect/coverage')
const claims = readdirSync(review).filter(name => name.endsWith('.json')).sort()
  .flatMap(name => json(resolve(review, name)))
const versions = { effect: '4.2.1', '@effect/sql-pg': '4.2.1', '@effect/sql-sqlite-node': '4.2.1', '@effect/ai-openai': '4.2.1', '@effect/ai-anthropic': '4.2.1', '@effect/ai-google': '0.16.0' }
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
    'Clock', 'Runtime', 'Effectable', 'References', 'ErrorReporter', 'LogLevel', 'Cron',
    'Ref', 'SynchronizedRef', 'SubscriptionRef',
    'Supervisor', 'FiberDiagnostics', 'ManagedRuntime', 'Pull', 'Take', 'ChannelSchema',
    'reactivity/Reactivity', 'persistence/KeyValueStore', 'persistence/Redis',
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
const internal = node => ts.getJSDocTags(node).some(tag => tag.tagName.text === 'internal')
for (const [name, path] of modules) {
  const file = program.getSourceFile(path)
  if (!file || file.parseDiagnostics.length) throw Error(`cannot parse ${path}`)
  const symbol = checker.getSymbolAtLocation(file)
  if (!symbol) throw Error(`not a module: ${path}`)
  files[name] = hash(file.text)
  const lineOf = node => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
  const record = (key, node) => {
    const id = name + '#' + key
    const entry = inventory.get(id) ?? { kind: [], lines: [] }
    entry.kind.push(ts.SyntaxKind[node.kind])
    entry.lines.push(lineOf(node))
    inventory.set(id, entry)
  }
  // Keep the original top-level inventory intact. Exclude @internal members
  // when expanding namespaces and local export aliases.
  const members = (owner, list, expansion) => {
    for (const member of list) {
      if (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue
      if (!member.name) {
        // Overloads share the owner's review and never increase the API count.
        if (ts.isTypeElement(member) && !internal(member)) {
          const entry = inventory.get(name + '#' + owner)
          entry.signatures ??= []
          entry.signatures.push({ kind: ts.SyntaxKind[member.kind], line: lineOf(member) })
        }
        continue
      }
      if (ts.isPrivateIdentifier(member.name) || (expansion && internal(member))) continue
      const key = owner + '.' + member.name.getText(file)
      record(key, member)
      if (member.type && ts.isTypeLiteralNode(member.type)) members(key, member.type.members, expansion)
    }
  }
  const shape = (key, d, expansion) => {
    if (ts.isInterfaceDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d)) members(key, d.members, expansion)
    if (d.type && ts.isTypeLiteralNode(d.type)) members(key, d.type.members, expansion)
    // Context.Service classes declare methods in the service shape.
    if (ts.isClassDeclaration(d)) {
      for (const clause of d.heritageClauses ?? []) for (const t of clause.types) {
        let expr = t
        while (expr) {
          for (const arg of expr.typeArguments ?? []) if (ts.isTypeLiteralNode(arg)) members(key, arg.members, expansion)
          expr = expr.expression
        }
      }
    }
  }
  function exportsOf(scope, prefix = '') {
    for (const item of checker.getExportsOfModule(scope)) {
      const key = prefix + item.getName()
      let namespace = false
      for (const d of item.getDeclarations() ?? []) {
        if (d.getSourceFile() !== file) continue
        // Merged namespaces also expose class statics already visited by shape.
        if (prefix && (ts.isClassElement(d) || ts.isEnumMember(d) || internal(d))) continue
        record(key, d)
        if (ts.isModuleDeclaration(d) && ts.isIdentifier(d.name) && !internal(d)) namespace = true
        if (ts.isExportSpecifier(d) && !internal(d)) {
          // Keep the public spelling and export line, e.g. Schedule.while.
          for (const target of checker.getAliasedSymbol(item).getDeclarations() ?? []) {
            if (target.getSourceFile() === file && !internal(target)) shape(key, target, true)
          }
        } else shape(key, d, !!prefix)
      }
      if (namespace) exportsOf(item, key + '.')
    }
  }
  exportsOf(symbol)

  // Count each direct provider extension once, under its declaring file.
  // Google augments @effect/ai, while the other providers augment effect/ai.
  if (!name.startsWith('@effect/ai-')) continue
  for (const d of file.statements) {
    if (!ts.isModuleDeclaration(d) || !ts.isStringLiteral(d.name) || internal(d)) continue
    const target = /^@?effect\/ai\/([^/]+)$/.exec(d.name.text)?.[1]
    if (!target || !modules.has('effect/ai/' + target) || !d.body || !ts.isModuleBlock(d.body)) continue
    for (const face of d.body.statements) {
      if (!ts.isInterfaceDeclaration(face) || !(ts.getCombinedModifierFlags(face) & ts.ModifierFlags.Export) || internal(face)) continue
      for (const field of face.members) {
        if (ts.isPropertySignature(field) && !internal(field))
          record(target + '.' + face.name.text + '.' + field.name.getText(file), field)
      }
    }
  }
}

// Evidence can also point to imported helpers (ai_collected_parts, ai_tracker,
// provider_contracts, redis) or source generators (pack_ecma,
// ai_client_schemas). Only reviewed standalone comparisons belong here.
const additionalComparisons = [
  ...[
    'context_copies', 'ai_response_provider', 'rc_ref_idle', 'layer_fresh', 'ai_tool_native',
    'effect_dynamic_record', 'ai_openai_provider', 'rpc_auth', 'rpc_stdio_window', 'http_builder_declarations', 'effect_function_calls', 'schedule_upstream', 'trace_logs_upstream',
    'ai_decision_model', 'ai_tool_collection', 'http_client_upstream', 'pubsub_upstream', 'rpc_socket_io', 'sqlite_queue_refresh',
    'ai_http_details', 'fiber', 'http_payloads', 'layer_store', 'persistence', 'resource_scope',
    'sink_reduce', 'stm', 'stream', 'plan_lifetime', 'rpc_binary_http', 'rpc_binary_routing', 'rpc_binary_shapes', 'rpc_binary_workers', 'sql_host_composition',
    'ai_decision_commit', 'ai_embedding', 'ai_media', 'ai_stream_batches', 'ai_tool_model', 'cache_callbacks', 'cache_generations', 'cause_upstream', 'eager_effectable_upstream', 'effect_bracket',
    'http_client_layers', 'http_client_transport', 'http_path_patterns', 'http_request_scopes',
    'memory_circuit', 'otlp_dispatch', 'otlp_exporter', 'owned_traversal', 'parse_products', 'persistence_boundaries',
    'queue_dispatch_lease', 'queue_dispatch_pg', 'queue_journal', 'registered_security', 'rpc_fingerprint', 'span_capture', 'sql_cursor',
    'sql_extensions', 'sql_fields', 'sql_model', 'sql_nested', 'sql_services', 'stream_buffer_sink',
    'stream_select', 'stream_zip_partition', 'workflow_activity_state', 'workflow_barrier', 'workflow_driver',
    'workflow_notify', 'workflow_recovery', 'workflow_stored_dispatch'
  ].map(name => `tests/effect/${name}.mjs`),
  'libs/persistence/tests/outbox.mjs',
  'libs/sql/tests/bindings.mjs',
  'libs/sql/tests/pg_bindings.mjs',
  'libs/sql/tests/pg_trace.mjs',
  'libs/sql/tests/pg_verified.mjs',
  'libs/workflow/tests/race_restart.mjs',
  'libs/workflow/tests/sql_restart.mjs'
]
const evidenceScripts = new Set()
const checks = new Set()
for (const claim of claims) {
  if (!Array.isArray(claim.api) || !claim.api.length) throw Error('missing reference names')
  if (!['partial', 'verified', 'constraint'].includes(claim.state) || !claim.behavior || !claim.evidence?.length)
    throw Error('missing status, behaviour or evidence')
  for (const location of claim.evidence) {
    const [file, text] = location.split('#')
    if (!text || !read(resolve(root, file)).includes(text)) throw Error('stale evidence ' + location)
    if (file.endsWith('.mjs')) evidenceScripts.add(file)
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
for (const script of additionalComparisons) {
  if (!evidenceScripts.has(script)) throw Error('missing comparison evidence ' + script)
  checks.add(script)
}
const rerun = process.argv.includes('--verify') || process.argv.includes('--strict')
const miri = process.argv.includes('--miri')
const checksRun = []
if (rerun) for (const script of checks) {
  // tests/effect runners select their own backend or accept a trailing --miri.
  // Library runners use positional arguments for their own worker processes.
  const args = [script, dir]
  if (miri && script.startsWith('tests/effect/')) args.push('--miri')
  console.log(`[${checksRun.length + 1}/${checks.size}] ${script}`)
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  checksRun.push(script)
}
const counts = { open: 0, partial: 0, verified: 0, constraint: 0 }
for (const entry of inventory.values()) counts[entry.claim?.state ?? 'open']++
const out = resolve(root, 'target/effect-coverage.json')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify({ versions, files, checks: [...checks], checksRun, counts, api: Object.fromEntries([...inventory].sort(([a],[b]) => a.localeCompare(b))) }, null, 2) + '\n')
console.log(modules.size, 'source modules,', inventory.size, 'API names in', claims.length, 'review groups', counts)
console.log(checks.size, 'registered comparisons,', checksRun.length ? checksRun.length + ' passed in this invocation' : 'metadata only')
console.log(out)
if (process.argv.includes('--strict') && (counts.partial || counts.open)) process.exitCode = 1
