// Both clients run in child processes. The common server keeps timestamps and
// validates the actual requests outside the clients' measurement intervals.
import assert from "node:assert/strict"
import { cpus } from "node:os"
import { resolve } from "node:path"

delete process.env.BENCH_OPENAI_API_KEY
const lc = resolve(process.argv[2]), bench = resolve(process.argv[3])
const { tasks } = await import(resolve(bench, "server/suite.ts"))
const task = tasks.find((t: any) => t.id === "notice-surface")
const chatPrompt = "Use the tool test skill."
const warmup = 10, count = 100
const call = (id: string, name: string, args: object) => ({
  id, function: { name, arguments: JSON.stringify(args) }
})
const frames = [
  [{ reasoning: "Planning tool use. " },
   { tool_calls: [{ index: 0, ...call("call-main", "skill", { name: "tool-test" }) }] },
   { content: "<|tool_response>STRAY_AFTER_TOOL_CALL" }],
  [{ tool_calls: [{ index: 0, ...call("call-resource", "read_skill_file", { id: "skill-id", path: "notes.md" }) }] }],
  [{ content: "Finished after tools." }]
]
const skill = { id: "skill-id", name: "tool-test", description: "Use for provider tool tests",
  source: "localchat", path: "/fixtures/tool-test/SKILL.md", sourceLabel: "LocalChat",
  visible: true, editable: true, hasResources: true, diagnostics: [] }

async function consume(local: boolean, baseUrl: string) {
  const { Effect, Layer, ManagedRuntime, Stream } = await import(Bun.resolveSync("effect", lc))
  const { GenerationProvider } = await import(resolve(lc, "server/provider.ts"))
  const { ConversationRepository } = await import(resolve(lc, "server/repository.ts"))
  const { SkillRegistry } = await import(resolve(lc, "server/skills.ts"))
  const { runTrial } = await import(resolve(bench, "server/runner.ts"))
  const { defaults } = await import(resolve(bench, "shared/domain.ts"))
  function read(relativePath: string) {
    const content = "Content for " + relativePath
    return Effect.succeed({ skill: { skillId: skill.id, name: skill.name, source: skill.sourceLabel,
      relativePath, contentHash: "fixture", content, kind: "used" }, toolText: content })
  }
  const layers = Layer.mergeAll(
    Layer.succeed(ConversationRepository, { settings: Effect.succeed({
      providerName: "llama-swap", baseUrl, apiKey: "", summaryModel: null }) }),
    Layer.succeed(SkillRegistry, { list: Effect.succeed([skill]), read: () => read("SKILL.md"),
      readFile: (_id: string, path: string) => read(path) }))
  const runtime = ManagedRuntime.make(GenerationProvider.layer.pipe(Layer.provide(layers)))
  const samples: number[] = []
  try {
    const provider = await runtime.runPromise(GenerationProvider)
    for (let i = 0; i < warmup + count; i++) {
      const start = Bun.nanoseconds()
      if (local) {
        const chunks: any[] = Array.from(await runtime.runPromise(Stream.runCollect(provider.generate({
          modelId: "test-model", messages: [{ role: "user", content: chatPrompt }], systemPrompts: [],
          options: { reasoning_effort: "low", max_tokens: 4096 }, signal: AbortSignal.timeout(10000), conversationId: "fixture",
          skillCatalogBudget: 2048
        }))))
        assert.deepEqual(chunks.filter(c => c.type === "skill-read").map(c => c.skill.relativePath), ["SKILL.md", "notes.md"])
        assert.deepEqual(chunks.filter(c => c.type === "content").map(c => c.delta), ["Finished after tools."])
        assert.deepEqual(chunks.filter(c => c.type === "usage").map(c => c.outputTokens), [7, 7, 7])
      } else {
        const trial = await runTrial(task, { ...defaults, provider: "openai", baseUrl }, 1, AbortSignal.timeout(10000))
        assert.equal(trial.status, "passed")
        assert.equal(trial.inputTokens, 20)
        assert.equal(trial.outputTokens, 10)
      }
      const elapsed = Bun.nanoseconds() - start
      if (i >= warmup) samples.push(elapsed)
    }
  } finally { await runtime.dispose() }
  console.log(samples.join("\n"))
}

function quantiles(samples: number[]) {
  assert.equal(samples.length, count)
  assert.ok(samples.every(t => Number.isFinite(t) && t > 0))
  const values = samples.map(ns => ns / 1000).sort((a, b) => a - b)
  return { p50: values[49], p99: values[98] }
}

function comparable(request: any) {
  const body = structuredClone(request)
  body.stream ??= false
  body.max_tokens ??= 4096
  for (const t of body.tools) t.function.strict ??= false
  for (const message of body.messages) {
    // DerpL preserves the reasoning field for models requiring replay.
    // LocalChat's llama-swap path keeps it only in the streamed output.
    if ("reasoning" in message) {
      assert.equal(message.reasoning, "Planning tool use. ")
      delete message.reasoning
    }
  }
  return body
}

async function measure(local: boolean) {
  const name = local ? "localchat" : "toolcallbench"
  const rounds = local ? 3 : 2
  const requests: string[] = [], times: number[] = []
  const events = frames.map(round => [...round.map(delta => ({ choices: [{ delta }] })),
    { choices: [], usage: { completion_tokens: 7 } }]
    .map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n")
  const replies = local ? events : [
    { tool_calls: [{ type: "function", ...call("notice-1", "ui_notice", task.oracle[0].params) }] },
    { content: "Done." }
  ].map((message, index) => JSON.stringify({
    choices: [{ finish_reason: index ? "stop" : "tool_calls", message }],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  }))
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response(null, {status: 404})
      const body = await req.text()
      times.push(Bun.nanoseconds())
      const round = requests.length % rounds
      requests.push(body)
      return new Response(replies[round], { headers: { "content-type": local ? "text/event-stream" : "application/json" } })
    }
  })
  const baseUrl = server.url.origin + "/v1"
  let expected: any[] | undefined
  async function run(label: string, command: string[]) {
    requests.length = times.length = 0
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "inherit" })
    const stdout = await new Response(child.stdout).text()
    assert.equal(await child.exited, 0, label + " failed after " + requests.length + " requests")
    assert.equal(requests.length, (warmup + count) * rounds)
    const full = quantiles(stdout.trim().split("\n").map(Number))
    const middle: number[] = []
    const bytes = requests.slice(0, rounds).reduce((sum, body) => sum + Buffer.byteLength(body), 0)
    for (let i = 0; i < requests.length; i += rounds) {
      const current = requests.slice(i, i + rounds).map(body => comparable(JSON.parse(body)))
      assert.ok(current.every(r => r.stream === local))
      if (local) assert.ok(current.every(r => r.reasoning_effort === "low" && r.stream_options.include_usage))
      const results = current.at(-1).messages.filter((m: any) => m.role === "tool")
      assert.deepEqual(results.map((m: any) => [m.tool_call_id, m.content]), local
        ? [["call-main", "Content for SKILL.md"], ["call-resource", "Content for notes.md"]]
        : [["notice-1", '{"shown":true}']])
      assert.ok(!JSON.stringify(current).includes("STRAY_AFTER_TOOL_CALL"))
      expected ??= current
      assert.deepEqual(current, expected)
      if (i >= warmup * rounds) middle.push(times[i + rounds - 1] - times[i])
    }
    console.log(name, label, { requests: requests.length, requestBytes: bytes, completeUs: full,
      firstToLastRequestUs: quantiles(middle) })
  }
  try {
    await run(local ? "GenerationProvider" : "runTrial", [process.execPath, import.meta.path, lc, bench, name, baseUrl])
    const { model, messages, tools } = expected![0]
    const prompt = messages.at(-1).content
    assert.equal(prompt, local ? chatPrompt : task.prompt)
    assert.equal(tools.length, local ? 2 : 4)
    const system = messages.find((m: any) => m.role === "system")?.content ?? ""
    const fixture = JSON.stringify({ model, system, prompt, tools })
    await run("DerpL Agent", ["target/ai-stream-bench", baseUrl + "/chat/completions", name, fixture])
  } finally { server.stop(true) }
}

if (process.argv[4]) {
  await consume(process.argv[4] === "localchat", process.argv[5])
} else {
  const version = async (path: string) => (await import(Bun.resolveSync("effect/package.json", path))).version
  console.log({ cpu: cpus()[0].model, bun: Bun.version, localChatEffect: await version(lc),
    toolCallBenchEffect: await version(bench), warmup, count })
  await measure(true)
  await measure(false)
}
