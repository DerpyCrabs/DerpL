// Run from the repository root with the path to the Effect consumer being compared.
import { resolve } from "node:path"
import { cpus } from "node:os"

const consumer = resolve(process.argv[2])
const load = (name: string) => import(Bun.resolveSync(name, consumer))

if (process.argv[3]) {
  const { Effect, Layer, Redacted, Stream, ExecutionPlan, Schedule, Context } = await load("effect")
  const { LanguageModel } = await load("effect/ai")
  const { FetchHttpClient } = await load("effect/http")
  const { OpenAiClient, OpenAiLanguageModel } = await load("@effect/ai-openai")
  const client = OpenAiClient.layer({ apiUrl: process.argv[3], apiKey: Redacted.make("test") })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const model = OpenAiLanguageModel.layer({ model: "local", config: { store: false, max_output_tokens: 4096 } })
    .pipe(Layer.provide(client))
  const plan = ExecutionPlan.make({
    provide: Context.empty(), attempts: 2, schedule: Schedule.exponential(1, 2)
  })
  const samples: string[] = []
  await Effect.runPromise(Effect.gen(function* () {
    for (let i = 0; i < 110; i++) {
      let count = 0, first = 0, tokens = 0
      const start = Bun.nanoseconds()
      const source = LanguageModel.streamText({ prompt: "hello" })
      // LocalChat's provider maps error parts to a failed stream before
      // consuming output. Keep that failure inside the execution plan.
      const request = process.argv[4] === "plan"
        ? Stream.withExecutionPlan(source.pipe(Stream.mapArrayEffect((parts: any[]) => {
            const error = parts.find(part => part.type === "error")
            return error ? Effect.fail(error.error) : Effect.succeed(parts)
          })), plan, { preventFallbackOnPartialStream: true })
        : source
      yield* Stream.runForEach(request, (part: any) => Effect.sync(() => {
        if (part.type === "text-delta") {
          if (!count) first = Bun.nanoseconds()
          count += part.delta.length
        }
        if (part.type === "finish") tokens = part.usage.outputTokens.total
      }))
      const end = Bun.nanoseconds()
      if (count !== 512 || tokens !== 128) throw new Error("invalid streamed response")
      if (i >= 10) samples.push([first - start, end - start].join(" "))
    }
  }).pipe(Effect.provide(model)))
  console.log(samples.join("\n"))
} else {
  const frame = (part: object) => "data: " + JSON.stringify(part) + "\n\n"
  const payload = Array.from({ length: 128 }, (_, i) => frame({
    type: "response.output_text.delta", item_id: "m", output_index: 0,
    content_index: 0, delta: "text", sequence_number: i
  })).join("") + frame({ type: "response.completed", response: {
    id: "r", model: "local", created_at: 1700000000, output: [],
    usage: { input_tokens: 1, output_tokens: 128, total_tokens: 129 }
  } })
  const overload = frame({
    type: "error", code: "server_error", message: "retry", param: null, sequence_number: 0
  })
  let retry = false
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as { model: string, stream: boolean, input: unknown }
      if (req.method !== "POST" || new URL(req.url).pathname !== "/responses"
        || body.model !== "local" || !body.stream || !JSON.stringify(body.input).includes("hello"))
        return new Response("wrong request", { status: 400 })
      requests++
      return new Response(retry && requests % 2 ? overload : payload, { headers: { "content-type": "text/event-stream" } })
    }
  })
  const api = server.url.origin
  const effect = (await load("effect/package.json")).version
  const openai = (await load("@effect/ai-openai/package.json")).version
  console.log({ cpu: cpus()[0].model, bun: Bun.version, effect, openai, responseBytes: payload.length })
  try {
    for (const [label, command] of [
      ["Effect", [process.execPath, import.meta.path, consumer, api]],
      ["DerpL", ["target/ai-stream-bench", api + "/responses"]],
      ["Effect plan", [process.execPath, import.meta.path, consumer, api, "plan"]],
      ["DerpL plan", ["target/ai-stream-bench", api + "/responses", "plan"]],
      ["Effect retry", [process.execPath, import.meta.path, consumer, api, "plan"]],
      ["DerpL retry", ["target/ai-stream-bench", api + "/responses", "plan"]]
    ] as const) {
      retry = label.endsWith("retry")
      const before = requests
      const child = Bun.spawn([...command], { stdout: "pipe", stderr: "inherit" })
      const stdout = await new Response(child.stdout).text()
      if (await child.exited !== 0 || requests - before !== (retry ? 220 : 110)) throw new Error(label + " failed")
      const samples = stdout.trim().split("\n").map(line => line.split(" ").map(Number))
      if (samples.length !== 100) throw new Error(label + " incomplete")
      function micros(col: number) {
        const times = samples.map(pair => pair[col] / 1000).sort((a, b) => a - b)
        return { p50: times[49], p99: times[98] }
      }
      console.log(label, { firstDeltaUs: micros(0), completeUs: micros(1) })
    }
  } finally { server.stop(true) }
}
