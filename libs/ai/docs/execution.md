# Executing local tools

## Local tool output and progress

Set `failure_mode: FailureMode.Error` for operations that must stop on failure. Set `FailureMode.Return` when the model should receive a tool failure and may correct its next call. Invalid arguments in return mode skip the handler and the approval predicate. A successful visit to the final result commits the staged record with that turn.

`Agent.run_parts` passes an exclusive `ToolOutput` to each handler. Use `out.push(Content.Text(...))` or `out.push(Content.Bytes(...))` for direct content. Use `tool.handle` to keep the encoded application value alongside a separate model-facing representation. The typed mapper runs on final success only, after encoding and before the SDK releases the typed value. It may return `Ok(())` without writing any parts to send the encoded result. A handler's last `ctx.model_output(parts)` replaces earlier overrides and suppresses the mapper. An empty slice explicitly hides the encoded result.

```derp
let tool = Tool::[Add, Add] {
    name: "increment", description: Some("Add one"), failure_mode: FailureMode.Return
};
try tool.register(inout kit);
let usage = try agent.run_parts(inout chat, kit, options, stop, |call, inout out| {
    return tool.handle(call, inout out, |args, inout ctx| {
        try tool.preliminary(call, inout ctx, Add { x: 1u32 }, stop, |event| {
            return report_progress(event);
        });
        return Ok(Add { x: args.x + 1u32 });
    }, |result, inout target| target.push(Content.Text("Calculation complete")));
}, |event| report_event(event));
```

Derive `std.codec.schema.Schema` on argument records. Derive `std.codec.json.Json` on result records and `std.codec.schema.Schema` for validated record decoding. A progress visitor receives a borrowed `Event.ToolResult(result)` with `preliminary` set. It runs synchronously on the handler's thread and may stop the call. A rejected progress event fails the turn even when the handler ignores the error. Pass the worker's sibling cancellation view during parallel execution. Only terminal results reach the agent's visitor, history and provider. For a handler that should compute ahead of its progress visitor, use `tool.buffered` inside `tool.handle`.

```derp
fn count(input: Add, inout progress: Progress[u32]) -> Result[u32, AiError] can(Alloc, Block, Ffi) {
    var n = 0u32;
    while n < input.x {
        try progress.preliminary(n);
        n += 1u32;
    }
    return Ok(n);
}
```

```derp
return tool.handle(call, inout out, |args, inout ctx| {
    return tool.buffered::[Add](call, inout ctx, 2usize, stop, args, count, |event| report_progress(event));
}, |value, inout target| Ok(()));
```

`buffered` starts a joined worker for one tool and runs the progress visitor on the caller. A positive capacity counts unconsumed values. The queue holds at most that many encoded payloads, with one additional value in the visitor and at most one waiting to enter. Each payload is limited by `max_event_bytes`. The service or argument record must be `Sync` and the result must be `Send`. The worker should observe `progress.stop` and `progress.deadline` around its own blocking operations. Cancelling the parent or rejecting a progress event interrupts a blocked offer. The call waits for worker cleanup before returning. Completed updates are drained before a handler error. No progress enters model history. This API uses one worker per explicit call and leaves `Handler.run` on its ordinary synchronous path. See the [capacity and interruption comparison](../../../tests/effect/ai_progress.mjs).

A final `Event.ToolResult(result)` describes one complete local result, including every file and text part. The record carries the call ID, name, failure state, optional failure origin, encoded result, JSON flag and optional `model_output`. Read typed JSON with `result.decode::[T](inout errors)` and release any owned fields. Direct single-text output uses `json: false`. Direct multipart output has no separate application value. `model_output.get(index)` returns text or a file with media type, name, base64 or URL data, inline flag and encoded document options. Chat Completions uses `model_output.to_text()`, joining parts with newlines and substituting file descriptions such as `[image/png sum.png omitted]`. OpenAI Responses and Anthropic preserve multimodal arrays. Google keeps text in `functionResponse.response.output` and files in `functionResponse.parts`.

`FailureOrigin.Parameters`, `Handler` and `Result` identify the failing phase. In return mode, use `out.fail::[F](value)` to return a typed domain failure directly from the agent handler. An `AiError.ToolFailed` without a payload uses a fixed tag. Parameter and result validation failures include the toolkit method, tool name and a fixed description. Failure discards model overrides. Approval denial retains its distinct execution-denied value. Allocation, cancellation, timeouts, encoding and limit failures always abort. An agent turn accepts up to 128 tool calls by default. `max_event_bytes` bounds each encoded progress value and the aggregate encoded result plus mapped parts of each final output.

`Chat.for_tool_results` visits resolved local calls in prompt order, including after snapshot restoration. Hidden data is still present in application history and snapshots. Token counting excludes the encoded value when a model override is present. Protect snapshots and avoid logging results. The [loopback comparison](../../../tests/effect/ai_tool_results.mjs) exercises both installed Effect 4.2.1 adapters over 36 HTTP requests per SDK, including a follow-up after restoration. Run `node tests/effect/ai_tool_results.mjs` for ASan or append `--miri`. Validation descriptions differ between runtimes and are excluded from the comparison.

## Approving local tools

Register a guarded tool with `try tool.register_guarded(inout kit, Approval::[Args].Always)` to require approval for every call. For conditional approval use `Approval::[Args].Check(check)` with a pure `fn(Args, Slice[u8], Chat) -> bool` or `Approval::[Args].When(check)` with a fallible `fn(Args, Slice[u8], Chat) -> Result[bool, AiError] can(Alloc, Block, Ffi)`. Both receive the decoded arguments, the model's call ID and the preceding `Chat`. Returning true requests approval. An error prevents that call and aborts the round. Other calls may have started.

1. Run the agent. The visitor receives `Event.ToolApprovalRequest(request)` for each guarded call requiring a decision. A fresh `request.approval_id` identifies this decision. The model's `request.tool_call_id` identifies the corresponding call. The agent completes immediate calls and returns the usage so far. Check `chat.awaiting_approval()` before asking for another turn.
2. Use `chat.for_approvals(|request, call, response| ...)` to present the exact name and arguments. Copy IDs out of the callback. A recorded response remains visible until dispatch. Persist the chat before or after collecting decisions. Authenticate snapshots and the person supplying each decision.
3. Record one response per ID with `try chat.respond(ApprovalResponse { approval_id: id, approved: false, reason: "outside the requested scope" })`. Set `approved: true` to allow a call. A stale, unknown or duplicate ID fails with `AiError.InvalidApproval`.
4. Run the agent again on the same or restored chat. It checks the full batch before dispatch. Missing answers return `AiError.ApprovalRequired` without executing any guarded call or contacting a model. An empty toolkit returns `AiError.ToolkitRequired`. Approved calls must still pass registration, argument, budget and allowlist checks. Rebind the original handlers and policies after restoring a chat.

By default `kit.generate_id()` returns `id_` followed by 16 random alphanumeric characters. To supply an application-specific generator, bind it before running the agent.

```derp
let ids = try RandomIds.make(IdOptions {
    prefix: Some("review"), separator: "-", alphabet: "0123456789ABCDEF", size: 24usize });
try kit.bind_ids::[RandomIds](move ids);
```

The toolkit owns the `IdGenerator` service. When merging toolkits a later explicitly bound service replaces the earlier binding. Custom generators return an owned nonempty UTF-8 `StrBuf` or `AiError`. A generated ID longer than `max_event_bytes` fails with `Limit`. The stream rejects duplicate IDs in one round or a previous chat turn before emitting the duplicate. Snapshots retain the original IDs. Supply the generator again to create new IDs after restoring a chat.

`RandomIds.make` defaults to an unprefixed 16-character value. A present empty prefix keeps the separator. The separator must be nonempty and must not occur in the alphabet. A zero size or an empty alphabet yields only the configured prefix and separator. Sampling follows UTF-16 code units, with isolated surrogates replaced by U+FFFD during UTF-8 conversion. Approval requests require a nonempty result.

`kit.with_ids` installs a generator only for its callback. The previous generator is restored on either exit. Randomness comes from Linux `getrandom` with rejection sampling. Use IDs only for correlation. This service does not rewrite provider call IDs, citation indices or decision image UUIDs.

The agent emits approved results in the order you recorded the decisions, then denials in their decision order. This applies after restoring a snapshot too. A denial skips the handler and produces a failure result containing `{"type":"execution-denied"}` and an optional `reason`. The next provider request includes the results. Portable model requests and network encoders omit local approval records. A native `PartModel` factory can inspect the complete chat, including the original decisions. Local approval records do not count toward token budgets.

When an agent or `Chat.stream_bound` resumes decisions, it records the whole batch of approved results and denials before visiting the first result. Stopping there ends delivery immediately. Continuing from that chat or its saved snapshot skips those handlers, even if the next provider request failed. Fresh calls still follow the turn’s rollback rules.

A handler failure or cancellation during execution can leave external effects before the batch commits. Collected chat operations commit only when the entire operation succeeds. Use idempotent handlers when retrying failed operations.

Strict and deferred manual generation leave authorization to the caller. To enforce the local selection and issue approval requests without running handlers, set `Options.tool_call_validation` to `Some(ToolCallValidation.Guarded)`. In this mode `Generation.for_calls` visits only immediate calls. `for_parts` includes the full set and the approval requests. Append the generation, supply all immediate results, record decisions and resume with the agent. `Event.ToolCall` describes a proposed action and may precede an approval request. Never dispatch directly from that event. A direct `Tool.invoke` call is an application-controlled operation outside the agent's policy checks.

To process existing decisions before a manual turn, call `chat.resolve_approvals(kit, options, stop, visit)`. The visitor receives prior results. Use the returned owned chat as the prompt for fresh generation and dispose it after use. The original chat still holds the decisions. Reusing it can execute approved handlers again.

This protocol covers local tools in guarded `stream_text` and `generate_text`, `stream_bound`, `generate_bound`, `Chat.generate_bound`, `Chat.stream_bound` and the agent modes. For [OpenAI MCP approvals](hosted-tools.md#openai-remote-mcp), the provider executes the call after receiving the decision. `DecisionResponse.route` cannot suspend a chat and rejects guarded labels. The low-level `start_multi` transport rejects guarded toolkits with `AiError.Unsupported`. Raw `decode_stream` has no toolkit or policy context.

`Options.parallel_tool_calls` controls the model's permission to request multiple tools in one turn. OpenAI sends `parallel_tool_calls`. Claude inverts the option into `tool_choice.disable_parallel_tool_use` and uses an explicit automatic choice by default when tools are offered. The legacy forced JSON tool always disables parallel calls. The Google adapter rejects this option. It does not change local handler concurrency.

## Progress from registered handlers

Set `options.preliminary_buffer = 8usize` on `kit.handle`, `stream_bound`, `chat.stream_bound`,
`agent.run_bound` or `agent.trace_bound`. A registered handler can report
a value of its success type before returning its final answer.

```derp
try ctx.preliminary::[Add](inout output, Add { x: 1u32 });
```

The limit applies independently to each invocation. A handler waits
when its own queue fills. Other calls can continue publishing. Each producer checks its success schema before publishing. The caller visits each
`Event.ToolResult` with `preliminary` set. Calls can interleave and each
call's updates retain their original order. Rejecting an update stops
admission, wakes blocked producers and joins the workers. Only terminal
results enter the conversation or count toward a completed batch.
If the visitor stops during progress or an update fails schema validation,
`Chat.stream_bound` keeps the calls already delivered to the chat. The
[progress comparison](../../../tests/effect/ai_progress.mjs) checks the
exported history against Effect for both interruptions.

The default `usize.MAX` leaves capacity unbounded. Zero returns `AiError.InvalidPreliminaryBuffer` before the handler starts.
Collected turns and previously approved calls check each update and discard it.
An invalid update stops the call even if the handler ignores the error or
uses `FailureMode.Return`. Direct dispatch delivers progress to
the same visitor before its terminal result. The output mapper applies
only to the final result. See the [capacity-one and cancellation
tests](../tests/parallel_tools.derp) and the [Claude
comparison](../../../tests/effect/ai_bound.mjs).

## Local tools in parallel

`Options.tool_concurrency` defaults to `std.linux.task.UNBOUNDED`. All
independent calls in the response may run at once. Set a positive limit
when native threads, memory or downstream connections are scarce. Use
`1` for serial execution. Set it on `generate_bound`, `stream_bound` or
`Agent.run_bound`. The option is independent of the model's permission to
request several tools. Bind a `Sync` service. Thread creation and joining
require the `Panic` capability on these entry points. `Agent.trace_bound` gives
each worker its own span context and propagates the caller's parent and
trace settings. Span creation order can differ from result order.

In bound streams, each completed server call waits for the next decoded
SSE event, WebSocket message or native frame that produces a part, or for
a successful end of stream. Validation and approval use a concurrency slot
and the original prompt. Tool updates can arrive during a blocked provider
read. An incomplete finish cancels active calls and produces interrupted
results only for unresolved calls. Earlier approvals and terminal results
survive. See the [gated stream comparison](../../../tests/effect/ai_live_tools.mjs).

Collected turns check the full batch before dispatch. Workers share
the deadline and receive cancellation through `ToolContext.stop`. A failed
worker interrupts its siblings. Streamed results enter history in completion
order. A later error can roll back the batch after a visitor has received
some events. A collected turn exposes new results in completion order
only after every job succeeds. Previously approved calls run concurrently
and contribute terminal results in decision order. Denials follow them.
See the [concurrency comparison](../../../tests/effect/ai_concurrency.mjs).
Side effects already performed by a handler survive failure. [The tests](../tests/parallel_tools.derp) make the
first handler wait for the second and check sibling cancellation.

For independent tools, use `agent.run_parallel::[Service](inout chat, kit, options, stop, concurrency, service, handle, visit)`. The shared service must be `Sync`. A named handler has the following signature.

```derp
fn handle(service: Service, call: Call, sibling: Cancellation,
    deadline: Option[Instant], inout output: ToolOutput)
    -> Result[(), AiError] can(Alloc, Block, Ffi)
```

The agent validates every call before starting a worker group of at most `min(concurrency, call_count)` workers. An unhandled failure signals its siblings. A failure returned to the model completes that worker normally. Pass the supplied cancellation and deadline to blocking operations. Parent cancellation and deadline expiry signal the same cancellation view while handlers are running. Handlers that ignore it must return before the agent can finish. The agent joins the workers, publishes results in model order on the caller thread and appends the turn to history. Worker failure discards staged results. External effects already performed by handlers cannot be undone. Each in-flight batch retains up to `max_tool_calls` results of up to `max_event_bytes` encoded bytes each, plus metadata. Choose limits according to available memory. Use sequential dispatch when a later call relies on an earlier result.
