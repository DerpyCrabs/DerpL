# Effect comparisons and benchmarks

## Language model runtime

Run `node tests/effect/ai_decision_commit.mjs --miri` to compare [cancellation during approval delivery](../../../tests/effect/ai_decision_commit.mjs) with Effect 4.2.1. The [native chat and agent cases](../tests/stream_batches.derp) stop at the first result, restore a snapshot and continue. Compare ordered results, handler calls, message options, OpenAI item IDs and text annotations. Native chat groups adjacent decisions and results in one tool message. The portable case compares the exact provider prompts and suffixes across incremental rejection, full retry, cancellation on response metadata and the next request.

Run `node tests/effect/ai_stream_batches.mjs --miri` to compare [decoded batches and approval tracking](../../../tests/effect/ai_stream_batches.mjs). The [DerpL fixture](../tests/stream_batches.derp) checks cancellation, span contents, strict and dynamic arguments, interrupted calls with zero handler starts, approval and denial, the next request after a full retry, and structured generation. The installed OpenAI adapter runs against a local client stub to check replay of an unfinished hosted item.

Run `node tests/effect/ai_portable_runtime.mjs --miri` to compare [portable model calls](../../../tests/effect/ai_portable_runtime.mjs) against installed Effect 4.2.1 with TypeScript available. The [four focused tests](../tests/portable_chat.derp) cover tokenizer candidates, scoped transformer selection, structured output rollback, streamed interruption and continuation, automatic tool results, caller and model span ancestry, and embedding resolver links. This comparison uses Miri and local providers only.

Run `node tests/effect/ai_model_boundaries.mjs --miri` to compare [scoped model services and response tracking](../../../tests/effect/ai_model_boundaries.mjs). The [DerpL fixture](../tests/model_boundaries.derp) checks nested name overrides, cleanup, typed toolkit acquisition failures, full replay after a rejected collection, metadata-only stream replay, and the transformed prefix on provider and visitor failures.

Run `node tests/effect/ai_model_runtime.mjs --miri` to compare 30 local requests against Effect 4.2.1. The [fixture](../../../tests/effect/ai_model_runtime.mjs) records provider options, ordered parts, handler counts, typed and encoded results, usage and structured projections for generated text, live streams and generated objects. The [DerpL test](../tests/model_runtime.derp) also checks snapshot replay and incomplete text blocks.

Run `node tests/effect/ai_attempts.mjs --miri` with the provider installations below and the WebSocket dependency from the [live transcription comparison](transcription.md). The [comparison](../../../tests/effect/ai_attempts.mjs) makes 10 execution-plan attempts, 18 scoped model calls and four WebSocket sessions per SDK on loopback. It checks ordered results, retries after a failed handler or projection, fallback to Claude, unchanged inputs, model restoration on errors and complete realtime configuration replacement. DerpL also reopens persisted history after success and exhaustion.

## Standalone tools and portable parts

Run `node tests/effect/ai_output_contracts.mjs --miri` to compare [output codecs and portable inputs](../../../tests/effect/ai_output_contracts.mjs) against installed Effect 4.2.1. The [DerpL test](../tests/output_contracts.derp) exercises both provider codecs in both directions, UTC response metadata, skill frontmatter, prompt identity and nested prompt diagnostics. It needs no provider credentials.

Run `node tests/effect/ai_resolution.mjs --miri` with the Effect 4.2.1 installation below. The [comparison](../../../tests/effect/ai_resolution.mjs) uses local models to check streamed updates, decisions recorded in reverse order, discarded progress and 57 encoded inputs against five decoders. DerpL also checks visitor cancellation, rollback and restoration.

## Comparing provider adapters

Install the reference packages in separate directories. The Google adapter uses Effect 3 and `@effect/ai`. The OpenAI and Anthropic adapters use Effect 4 and `effect/ai`.

```sh
npm install --prefix target/effect-reference --ignore-scripts --save-exact \
  effect@4.2.1 @effect/ai-openai@4.2.1 @effect/ai-anthropic@4.2.1
npm install --prefix target/effect-google-reference --ignore-scripts --save-exact \
  effect@3.22.6 @effect/ai@0.37.0 @effect/platform@0.97.2 @effect/ai-google@0.16.0
node tests/effect/providers.mjs --miri target/effect-reference/node_modules target/effect-google-reference/node_modules
```

The [comparison](../../../tests/effect/providers.mjs) starts a loopback HTTP server and runs 32 requests per SDK through the installed adapters and DerpL. Omit `--miri` for the sanitized native test. It checks routes, credentials, sampling and provider settings, buffered objects, malformed output, usage, rate limits and streamed text. Local tool cases compare default, named, required and disabled selection plus automatic and required subsets. The test checks declaration order, matching call IDs, parameter fragments, bound handler results and the order of tool events. Claude also exercises a synthetic response tool with surrounding prose. Google pairs a hosted code call with its result and rejects that tool on an older model before dispatch.

Run `node tests/effect/ai_openai_provider.mjs --miri` for the [OpenAI service comparison](../../../tests/effect/ai_openai_provider.mjs). Both SDKs run against local HTTP executors. The checks compare network diagnostics with and without a nested connection error, capture ordered embedding requests across concurrent configuration overrides and compare complete stored and inline history arrays. Each runtime checks cause identity before serialization.

The [contract checks](../../../tests/effect/provider_contracts.mjs) compare all 129 known model names, one custom and sixteen built-in Anthropic declarations, invalid declarations and five rate-limit records including nanosecond and infinite delays. The fixtures use synthetic credentials and responses. They check adapter behavior on loopback. Acceptance of particular settings by cloud models is outside this comparison.

Equivalent text and schema wrappers are normalized. Google 0.16 uses the OpenAPI subset in `parameters` and `responseSchema`, with one object wrapping function declarations. DerpL uses the JSON Schema fields and an array of tools. Malformed structured output is compared by error category. The rate-limit records also compare message, retryability and exported JSON.

Run the [hosted tools comparison](../../../tests/effect/ai_hosted.mjs) with the Effect 4.2.1 OpenAI adapter and the Google 0.16 reference on Effect 3.

```sh
node tests/effect/ai_hosted.mjs
node tests/effect/ai_hosted.mjs --miri
```

The comparison checks all nine OpenAI and four Google descriptors across 488 configuration, parameter and result cases, including failure statuses, Unicode attribute limits and the three projected local inputs.

Each OpenAI SDK makes four loopback HTTP calls. The comparison checks stable and preview web search, nested file filters and ranking, automatic and named containers, an allowlist with a synthetic domain secret, a failed search with partial results, interleaved code and function arguments, IDs, terminal deduplication, finish reasons and usage. It restores the DerpL chat before comparing the next request against Effect's `Prompt.fromResponseParts`, with storage both disabled and enabled. The comparison maps Effect tool names to wire types and empty JavaScript parameters to JSON `{}`. Neither client uses a paid API.

Run the [image generation comparison](../../../tests/effect/ai_images.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_images.mjs
node tests/effect/ai_images.mjs --miri
```

Each SDK makes four loopback calls with synthetic image bytes. The test compares both mask variants, two interleaved calls, three preliminary results, failure and success, buffered responses and the stored references after history restoration. Additional cases check invalid options, wrong item or output IDs, duplicate and late previews, malformed payloads, byte limits and visitor cancellation.

Run the [streamed parts comparison](../../../tests/effect/ai_parts.mjs) with the Effect 4.2.1 packages above.

```sh
node tests/effect/ai_parts.mjs
node tests/effect/ai_parts.mjs --miri
```

Each SDK makes six loopback HTTP calls. The comparison checks interleaved OpenAI messages, two Anthropic blocks, every text event and ID, response and model IDs, the OpenAI creation time and the next request's ordered role and text pairs. Each provider continues both from local history and from the encoded Effect stream. The comparison also checks ten response arrays against Effect `Prompt.fromResponseParts`, including metadata merges, incomplete blocks, hosted and local results, approvals, files and message ordering. DerpL fixtures also check malformed streams, unsupported snapshot versions, refusal text, citation deduplication and signed Google reasoning, text, files and calls across truncation and restoration.

Run the [finish metadata comparison](../../../tests/effect/ai_http_details.mjs) with the Effect 4.2.1 OpenAI and Anthropic packages.

```sh
node tests/effect/ai_http_details.mjs
node tests/effect/ai_http_details.mjs --miri
```

Each SDK makes four loopback calls. The comparison covers streaming and buffered responses, request and response service tiers, cache diagnostics, raw Anthropic usage deltas, HTTP status, header redaction, restoration and truncation. Local fixtures check Google finish metadata and malformed snapshot rejection.

Run the [reasoning comparison](../../../tests/effect/ai_reasoning.mjs) with the same Effect 4.2.1 packages and the Google 0.16.0 environment.

```sh
node tests/effect/ai_reasoning.mjs
node tests/effect/ai_reasoning.mjs --miri
```

The two SDKs each make eight loopback requests. The comparison covers IDs, event order, deltas, signed and redacted metadata, stored references and replay after a snapshot. The Google reference drops thought signatures in its prompt conversion. The test compares display text there and separately verifies that the DerpL request retains both signatures.

Run the [approval comparison](../../../tests/effect/ai_approval.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_approval.mjs
node tests/effect/ai_approval.mjs --miri
```

Effect `Chat.streamText` with the OpenAI adapter and DerpL `Agent.run` each send nine loopback requests. The comparison checks approval, denial with and without a reason, an empty toolkit, call IDs and arguments, returned results and a further request after restoring resolved history. DerpL tests include a mixed batch, parallel approval, out-of-order decisions, manual dispatch and invalid snapshots.

Run the [embedding comparison](../../../tests/effect/embeddings.mjs) with the same dependencies.

```sh
node tests/effect/embeddings.mjs
node tests/effect/embeddings.mjs --miri
```

The test compares 13 HTTP requests from each implementation, including complete JSON bodies, paths, authentication, returned vectors and usage. OpenAI uses `OpenAiEmbeddingModel.model` with a scoped configuration override. Google 0.16 exposes `GoogleClient.client.BatchEmbedContents`. The test connects that generated client to `@effect/ai` 0.37's cached `EmbeddingModel.make`. It checks document and query isolation, batch size, duplicates and cache hits. Standalone resolver checks cover context grouping and failure propagation when a provider returns too few rows. Separate DerpL socket tests exercise LRU eviction, TTL boundaries and dimension errors. DerpL HTTP adapters enforce equal finite widths even when a provider SDK would accept a malformed row.

The [automatic embedding comparison](../../../tests/effect/embedding_dispatch.mjs) exercises grouped concurrent submissions, repeated inputs, reverse wire order, cancellation, resolver span links, custom models and 18 portable schema cases.

The [bounded embedding comparison](../../../tests/effect/ai_embedding.mjs) exercises 24 HTTP requests per SDK, including 101 Google inputs, scoped OpenAI organization and project headers, configuration overrides, pre-tokenized arrays, aggregate usage and a malformed second chunk. It compares automatic retries against an Effect retry around the same logical operation. Effect 4.2.1 sends each `embedMany` as one request, so the comparison supplies its expected chunks explicitly. Google uses the Effect 3 resolver with `maxBatchSize: 100`. DerpL additionally rejects changing vector widths between chunks and between calls to a registered source.

```sh
node tests/effect/ai_embedding.mjs
node tests/effect/ai_embedding.mjs --miri
```

## Reproducing the streaming comparison

From the checkout root, with Bun and a project containing `effect` and `@effect/ai-openai` installed, run

```sh
bin/derp build bench/ai_stream --release -o target/ai-stream-bench
bun bench/ai_stream/run.ts ../LocalChat
```

Both clients use the same loopback server and OpenAI Responses prompt. Each checks 128 four-byte text deltas and final token usage. The harness measures direct calls, a successful planned stream and a planned stream that retries once after an SSE error and a 1 ms delay. It warms up ten streams per mode and reports p50 and p99 for 100 sequential requests. Durations start before each request and end at the first text delta and stream completion. The server sends a prebuilt response in one write. This measures client HTTP and event processing overhead without model generation or remote network delays.


## Checking the consumer paths

With the release binary above and both sibling projects installed, run

```sh
bun bench/ai_stream/integration.ts ../LocalChat ../ToolCallBench
```

The harness imports LocalChat's `GenerationProvider` and ToolCallBench's `runTrial`. It runs each consumer and the DerpL agent in separate processes against the same loopback server and prebuilt replies. LocalChat exercises streamed `skill` and `read_skill_file` rounds, reasoning and suppression of stray tool text. ToolCallBench runs the buffered `notice-surface` scenario. DerpL takes its model, initial messages and complete tool catalog from the reference request, including the three distractor tools. All continuation requests are compared after normalizing omitted defaults and the extra reasoning replay field. No external API or real skill files are used.

Each path warms up ten times and records 100 sequential interactions. `completeUs` includes the client operation, tool handling and result checks, excluding process startup. `firstToLastRequestUs` measures the time between receiving the first and final request bodies of one interaction on the common server. It includes the intermediate tool work, response parsing, follow-up serialization and loopback transport. It excludes both initial setup and final response processing.

For comparisons on a hybrid CPU, keep the server and all clients on the same set of cores between runs. On this Core i7-13700K, CPUs 4, 6, 8 and 10 are separate performance cores. Check the local CPU topology before reusing these IDs.

```sh
taskset -c 4,6,8,10 bun bench/ai_stream/integration.ts ../LocalChat ../ToolCallBench
```

One run with that affinity, Bun 1.4.5, Effect 4.2.1 and DerpL 0.26.0 release gave the following timings in microseconds.

| Client | HTTP rounds | Request bytes | Complete p50 | Complete p99 | First to last request p50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| LocalChat 46cab5f | 3 | 4822 | 719.9 | 2962.4 | 423.5 |
| DerpL streaming agent | 3 | 4890 | 71.6 | 98.3 | 39.9 |
| ToolCallBench 356e34b | 2 | 5421 | 520.1 | 2580.8 | 225.1 |
| DerpL buffered agent | 2 | 5607 | 59.3 | 126.8 | 21.8 |

The earlier buffered baseline was 60 µs complete and 21 µs between requests. A later run measured 145 and 54 µs. Running the exact binary from that slower run on the performance cores above gave 58 and 21 µs, while CPUs 16–19 (efficiency cores) gave 135 and 49 µs. The slower run did not record CPU placement, so its cause remains uncertain.

ToolCallBench passes schema objects to `Tool.dynamic` and retrieves them with `Tool.getJsonSchema`. The DerpL harness serializes the same schemas. The toolkit checks each for a single valid JSON object and stores the original bytes. Scanning the four schemas without building temporary trees reduced user-space instructions in the buffered DerpL process from 51.18 million to 50.12 million in a separate `perf stat` comparison on CPU 10, including startup and all 110 interactions. Registration precedes the first request. The median between requests was 21.5 µs in both profiles.

These are local application-path measurements with synthetic responses. `runTrial` builds a simulated world, records a trial trace and grades the result. The DerpL harness checks the expected notice arguments, count, text and usage directly. The LocalChat path uses its llama-swap HTTP adapter. Remote inference, real file I/O and a model choosing among tools are outside this measurement.

Run the [persisted chat comparison](../../../tests/effect/ai_chat.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_chat.mjs
node tests/effect/ai_chat.mjs --miri
```

Each SDK reopens the session between five OpenAI loopback requests. The test compares roles, text and the grouping of persisted message IDs after a buffered reply, a schema failure, an owned structured value and an interrupted stream. Effect uses its in-memory backing service. DerpL repeats the requests against a private temporary directory, a native memory store and a generic `MemoryPersistence` binding. The fixture passes raw prompt rows between Effect and DerpL in both directions. Fixed clocks check TTL refresh, the exact expiration boundary, zero lifetime and saving an expired backing handle. The file check verifies removal and rejects stale writers after recreation.

Six additional streams stop on a text prefix, reasoning delta, argument fragment, client call, approval request or finish event. The comparison checks the restored messages and ID grouping after each stop. The prefix case interrupts an Effect fiber and signals a DerpL cancellation token. DerpL also answers the restored client call and resumes the approval through a second save. Thirty-two competing updates to one in-memory revision must give exactly one successful publication. Additional checks exercise expiration and renewal, malformed snapshots, stale writers, save failure after generation, visitor cancellation and an approval resumed by a new handle.

Run the [source comparison](../../../tests/effect/ai_sources.mjs) with the Effect 4.2.1 OpenAI and Anthropic packages and the separate Effect 3 Google adapter described above.

```sh
node tests/effect/ai_sources.mjs
node tests/effect/ai_sources.mjs --miri
```

The two SDKs each make six HTTP requests to loopback. The comparison normalizes source IDs and URLs and checks nine citations live, in the completed generation and after snapshot restoration. It also compares the annotated OpenAI assistant message, the Anthropic document inputs and the next request's role and text order. Local cases exercise repeated IDs, multiple active blocks, tool documents, truncation, invalid ranges, output limits, visitor errors and provider switching.
