# Saving and restoring a chat

Use `let data = try chat.export_json()` and `let restored = try Chat.from_json(data.as_slice(), byte_limit)`. Dispose both owned values. The maximum applies to the complete serialized input before parsing. Snapshot version 4 stores each response's half-open range of records, text IDs, model metadata, local call and provider item IDs, storage flags, hosted call and result pairs, finish reason, usage, filtered HTTP response headers and finish metadata. Import checks OpenAI and Anthropic pair order, IDs, names and completion within each response. This version records SDK names for Anthropic hosted results, distinguishes fetched titles from attachment filenames, stores Claude cache breakpoints and keeps preview web searches separate. Import rejects every other version with `AiError.InvalidRequest`. This is a DerpL storage format. It cannot decode Effect prompt JSON directly.

Storage also includes the system prompt, messages, file data, signatures, reasoning, local calls and results, hosted blocks and citations. Distinct record roles distinguish typed and mapped tool results and each failure origin. `chat.len()` counts records, including metadata. Read summaries with `chat.response(index)` for indices below `chat.response_count()`. Truncation discards summaries with their old turns and adjusts the ranges of remaining responses. Supply transport credentials, handlers and model configuration separately.

Treat the JSON as confidential application state. Authenticate persisted data before resuming a session. The version and structure checks do not prove that the claimed roles, usage or signatures are authentic. Restoring history does not execute calls. Cross-protocol continuation omits provider-specific reasoning, hosted activity, citations and generated files.

## Stateful turns and persisted sessions

The methods on a mutable `Chat` accept a new user string and update history. The [standalone functions](generation.md) take an already assembled prompt. Use the methods when the next request should include this turn automatically.

- `chat.generate_text(prompt, kit, options, stop)` returns an owned `Generation` already appended to the chat. Dispose it once finished.
- `chat.generate_object::[T](prompt, options, stop, inout errors)` appends the response only after validation. The caller owns the decoded record. A legacy Claude synthetic result is stored as assistant JSON to avoid replaying a pending tool.
- Both methods roll back the user string if generation fails. `chat.stream_text(prompt, kit, options, stop, visit)` instead keeps the user string and partial output on interruption. It retains text in block start order, completed reasoning blocks and decoded local calls. An unclosed text block contributes only nonempty text. Unfinished reasoning, argument fragments and preliminary tool results stay out of history. If the visitor stops on the finish event, the complete turn and its usage survive in the native snapshot.
- `chat.generate_bound(Some(prompt), kit, options, stop)` collects one model response and runs its [bound server tools](execution.md#local-tools-in-parallel). The method returns after that turn even if the model asked for tools. Use `None` to continue from the results or to resume a decision recorded with `respond`. Answer outstanding client calls with `answer_client` first. The same method on `PersistedChat` saves the turn.
- `chat.stream_bound(Some(prompt), kit, options, max_steps, stop, visit)` dispatches bound server tools with the same concurrency limit and returns total usage. The stream includes tool results and any finish event emitted by each round. A first request always runs, including with a zero step budget. A new round starts only after a tool-call finish with at least one call and all its results. Client calls, pending approvals and incomplete finishes pause the loop. The same tool choice applies to every request. A call on the final round runs and its result stays in history. This matches Effect's `Chat.streamText` step policy. Use `Agent.run_bound` for a strict completion budget and first-round-only required tool selection.
- Use `None` to continue existing history after a step boundary, a multipart prompt, `answer_client` or `respond`. A stopped stream keeps the user input, completed turns and any partial text from the current model request. Once the model has finished, a visitor that stops on the last tool result or finish leaves the completed batch in history. A stop during the provider read retains delivered local calls, terminal results and local approval requests. Native snapshots use a range with `Finish.Unknown` and no usage for interrupted client calls and pending approvals. This lets a reopened handle use `answer_client` or `respond` before continuing with `None`. An interrupted OpenAI stream with a tracked response ID also retains a range with no finish. The next incremental request can use this ID on the same live chat. An error part is transient. A failed response with a finish retains `Finish.Error` and the reported usage. An unanswered server call stays in history without automatic execution. Interrupted hosted turns retain delivered calls, results, provider links and MCP approval requests. A native snapshot records `Finish.Unknown` and empty usage. Portable history reconstructs the pairing from the assistant message. A restored MCP proposal accepts `respond`. A bare OpenAI call cannot be replayed as a completed item. External tool effects cannot be undone. Make side effects idempotent.
- `PersistedChat.stream_bound` saves on both success and failure. [ai_steps.mjs](../../../tests/effect/ai_steps.mjs) compares nine step limits and stop conditions against Effect 4.2.1 using real Anthropic loopback requests, including a restored approval, cancellation during a second round and required tool selection across calls. Run `node tests/effect/ai_steps.mjs` for ASan or append `--miri`.

The owned `BoundGeneration` remains usable after the chat is closed. Read `answer.response.text` and `answer.response.summary` for model output and usage. Visit all new local calls with `answer.for_calls`, including those waiting for approval or a client. Use `answer.for_tool_results` for terminal results from this operation in content order. It visits resumed decisions, provider results and fresh local results. Use `answer.response.for_tool_results` for the provider results alone or `answer.for_parts` to inspect native provider details. Read `answer.response.summary.finish.reason()` for the portable finish label. A successful end without a finish part gives `"unknown"`. Dispose the answer with `(move answer).dispose()`.

`answer.for_parts` follows Effect's collected order. It visits resumed approval results first, then provider parts through the finish, then new local results in completion order. Approval requests are available as soon as their call is admitted. Set `tool_concurrency` to 1 when tools must run in call order. It accepts a `PartInput` visitor suitable for `ResponseEncoder.make_part`. Local results use `PartInput.Stream(Event.ToolResult(...))`. The remaining parts use `PartInput.Content`. The chat already contains the turn. Appending its response again would duplicate it.

A failed collected operation restores the previous history, including any pending decision. Retrying it can run an approved handler again. Use the call ID to deduplicate external writes. `Options.buffered` selects JSON transport independently of whether the operation collects its answer.

Run `node tests/effect/ai_collect.mjs` for ASan or append `--miri`. The [collected turn comparison](../../../tests/effect/ai_collect.mjs) exercises 36 HTTP exchanges per SDK against Effect 4.2.1 OpenAI and Claude. It compares mixed typed and dynamic calls, mapped output, returned and propagated failures, interruptions, approval and denial, and the next request after reopening the chat.

Bind `ChatStore` and `Clock` for persisted sessions. This example runs with a bound `LanguageModel` and returns `Result[Generation, SessionError]`.

```derp
with Clock = SystemClock {}, ChatStore = FileChatStore { directory: root };
let retention = SessionOptions { ttl_ms: Some(3600000u64), ..default };
var session = try PersistedChat.get_or_create("support", id, system, retention)
    else |e| return Err(SessionError.Save(e));
defer (move session).dispose();
return session.generate_text(prompt, kit, Options.defaults(), Cancellation.none());
```

`PersistedChat.get(store, id, options)` returns `ChatLookupError.NotFound(key)` for a missing or expired record. The key is an owned `StrBuf` containing the requested ID. Other failures carry `ChatLookupError.Store(cause)`. Dispose the key after matching or dispose the whole error. `get_or_create` persists a new history only in that case. Its system prompt applies only on creation. Read the identifier with `session.id()`. Use `session.history` for multipart input, approval decisions and truncation. Call `session.save()` to publish such edits. Disposing a session only releases memory.

The turn methods on `PersistedChat` save on success and failure. For agents and custom edits, use the same save boundary with `session.update`. The callback returns a non-linear result. A pause and a later approval can be saved by separate processes.

```derp
let usage = try session.update::[Usage](|inout history|
    agent.run(inout history, kit, options, stop, handle, visit));
```

`SessionError.Model` reports a failed operation with successful persistence. `Save` reports a storage failure and `Both` retains both errors. A failed save leaves in-memory edits available for inspection. Keep the same backend bound throughout a session. An exclusive mutable borrow serializes updates to one handle. Two handles can work concurrently. With the native memory and file stores a stale writer gets `ChatStoreError.Conflict` at publication and must reopen the chat. A tool may already have run before that conflict. Use idempotent handlers or serialize the entire operation externally.

Automatic turn saves assign a shared `messageId` to newly retained messages, including partial streamed responses. When the preceding message is an assistant response with a persistence ID, the next turn reuses that ID. Otherwise the session calls `SessionOptions.generate_id` or the default random generator. An explicit `save()` publishes the existing history unchanged. Portable prompts carry the ID under `options["effect/ai/Chat/Persisted"]`. Provider request bodies and tool-call IDs stay independent.

`MemoryChatStore.new()` creates a process-local store. Bind its owner with `with ChatStore = store` and dispose it after the last user has joined. Reads pin the current snapshot before copying it outside the lock. The revision counter spans all keys, so a deleted and recreated key rejects old writers. Expired entries are reclaimed on the next access to that key. Set a limit on the number of sessions at the application boundary if keys come from unbounded input.

`FileChatStore` expects a trusted private directory on a local Linux filesystem. Each store and chat ID is 1 to 180 bytes, encoded with base64url for path safety. Created directories use mode 0700 and snapshots use mode 0600. Data is plaintext. Writes compare revisions under a per-store directory lock, sync a temporary file, replace the previous file atomically and sync the directory. `Published(code)` means the replacement succeeded and the directory sync failed. Readers see a complete old or new snapshot. The lock is released before model or tool work. The file wraps the version 4 JSON in a private revision and expiration header. The file format is specific to DerpL. On lookup of an expired file, the reader takes the directory lock and rechecks the revision before deleting the file. A single `.retired` file per store records the highest deleted revision. New files start above that value, so an old handle cannot overwrite a recreated chat. No background scan runs.

`SessionOptions.max_bytes` bounds the serialized snapshot on read and publication, defaulting to 16 MiB. Serialization and parsing need additional memory. TTL uses wall time in milliseconds and refreshes at every successful save using the options of the current handle. The default has no expiry. Zero expires immediately. Custom `ChatStore` implementations specify their encoding with `portable()` and own namespace isolation, expiration and publication semantics.

## Generic backing stores

Bind [BackingPersistence](../../persistence/docs/exits.md#raw-stores), then open the named store once. This example uses a process-local owner and returns a storage error on a failed lookup or save.

```derp
with Clock = SystemClock {}, BackingPersistence = memory;
let store = try BackingChatStore.make(StoreId.Shared("support"));
with ChatStore = store;
var session = try PersistedChat.get_or_create("support", id, "", SessionOptions { ..default });
defer (move session).dispose();
try session.save();
```

The binding borrows its store name. Keep the same backing service in scope and pass the same namespace to the session. A different name fails with `InvalidId`. Each row uses the chat ID as key and [portable prompt JSON](prompts.md) as value, including persistence IDs. A malformed prompt fails with `ChatStoreError.History` and stays in storage. `ChatStoreError.Backing` preserves the failed persistence operation and its cause. The backing service receives a relative TTL in milliseconds and owns expiry.

As in Effect, saves replace the entire row. Revision zero denotes unconditional publication. A live handle can save again after expiry. Serialize competing writers externally if overwriting a later edit would lose work. Portable rows reconstruct assistant ranges from messages and omit native finish metadata, token usage and provider tracking. Choose a native store when those details or stale-writer rejection matter.
