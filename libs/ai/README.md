# AI services

Import the types and operations you need from [`ai`](ai.derp). Create a
[`Provider`](docs/providers.md) with the full endpoint URL, model and key.
Bind it with `with LanguageModel = model`. The provider owns its HTTP pool.
Dispose it after the last request.

## Choosing a chat operation

Start with `Chat.new(system)`. The methods below accept new input and update
the chat history. The [standalone functions](docs/generation.md) take an
assembled prompt and leave history management to the caller.

| Goal | Method |
| --- | --- |
| Collect one response and handle calls yourself | `chat.generate_text` |
| Visit borrowed events as they arrive | `chat.stream_text` |
| Decode and validate a typed result | [`chat.generate_object`](docs/structured.md) |
| Collect one turn and run its bound server tools | [`chat.generate_bound`](docs/sessions.md#stateful-turns-and-persisted-sessions) |
| Run bound tools over several streamed turns | [`chat.stream_bound`](docs/sessions.md#stateful-turns-and-persisted-sessions) |

Dispose owned answers and the chat independently. Copy any borrowed data
you need after a visitor returns. A failed `generate_bound` restores chat
history. Use call IDs to deduplicate external writes when retrying.

## Guides

- [Providers and custom transports](docs/providers.md), [streaming and response parts](docs/generation.md), [structured output](docs/structured.md)
- [Prompts and token budgets](docs/prompts.md), [snapshots and persisted sessions](docs/sessions.md)
- [Toolkits and typed handlers](docs/tools.md), [progress, approvals and parallel execution](docs/execution.md)
- [Application tools](docs/application-tools.md), [hosted tools and citations](docs/hosted-tools.md), [decisions and routing](docs/decisions.md)
- [Embeddings](docs/embeddings.md), [recording and live transcription](docs/transcription.md)
- [Failures and retries](docs/failures.md), [tracing](docs/telemetry.md)

## Verification

See the [Effect setup and comparisons](docs/comparisons.md) for reference
versions and benchmarks. From the repository root, compare collected turns
with OpenAI and Claude under ASan or Miri.

```sh
node tests/effect/ai_collect.mjs
node tests/effect/ai_collect.mjs --miri
```
