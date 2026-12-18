import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { testArgs } from './backend.mjs'

const root = fileURLToPath(new URL('../..',import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const moduleURL = pathToFileURL(req.resolve('effect/Context')).href
const C = await import(moduleURL)
const other = await import(moduleURL + '?second')
assert.notEqual(C,other)
const A = C.Service('ContextTest/A')
const ref = C.Reference('ContextTest/OtherCopyRef',{defaultValue: () => 'default'})
const source = other.add(other.empty(),A,1)
assert.equal(C.get(source,A),1)
assert.equal(C.get(source,ref),'default')

const service = C.Service('ContextTest/Replaced')
const replacement = {}
const [old,merged] = (() => {
  const first = {}
  return [new WeakRef(first),C.merge(C.make(service,first),C.make(service,replacement))]
})()
let collect = globalThis.gc
if (!collect) {
  setFlagsFromString('--expose_gc')
  try { collect = runInNewContext('gc') } finally { setFlagsFromString('--no-expose_gc') }
}
for (let i=0; i<8; i++) {
  await new Promise(done => setImmediate(done))
  collect()
  if (!old.deref()) break
}
assert.equal(old.deref(),undefined)
assert.equal(C.get(merged,service),replacement)

// Compile the unmodified source under a second module identity. The two
// copies must have different nominal types and independent cache statics.
const dir = mkdtempSync(resolve(root,'target/context-copy-'))
try {
  copyFileSync(resolve(root,'std/core/context.derp'),resolve(dir,'alternate_context.derp'))
  for (const [file,name] of [['tests/effect/context_copies.derp','cross_module'],
    ['tests/pass/context_overlay.derp','replaced_service_lifetime']]) {
    const output = execFileSync(process.env.DERP || 'bin/derp',testArgs(file,'-I',dir,'--filter',name),
      {cwd:root,encoding:'utf8'})
    assert.match(output,new RegExp('^PASS ' + name + '$','m'))
    process.stdout.write(output)
  }
} finally { rmSync(dir,{recursive:true,force:true}) }
