# Toolkits and handlers

## Files, reasoning and tool rounds

`Chat.user_parts` and `Chat.result_parts` copy an ordered slice of content. Supply raw bytes to `Content.Bytes`. The chat owns their base64 representation. `Content.Url` passes the address to the provider without fetching it on the application host. Truncation keeps multipart messages and related tool exchanges together. `Chat.len()` counts stored records, including the multipart header and its parts. `ByteTokenizer` counts stored bytes, including base64 payloads, and cannot predict a vision model’s token charge.

```derp
let parts = [Content.Text("Summarize the diagram"),
    Content.Bytes("image/png", "diagram.png", png),
    Content.Url("application/pdf", "https://example.org/report.pdf")];
try chat.user_parts(parts[..]);
let names = [ToolName { name: "lookup" }];
let options = Options {
    thinking: Some(Thinking.Effort(Effort.Medium)),
    tools: Some(ToolChoice.Auto),
    allowed_tools: Some(names[..]),
    ..default
};
```

| Protocol | User content | Tool result content | Reasoning and replay |
| --- | --- | --- | --- |
| OpenAI Responses | Text, image, PDF | Text, image, PDF | Summary items, IDs and encrypted content |
| Chat Completions | Text, image, compatible `video_url` servers | Text with file descriptions | Preserves `reasoning` or `reasoning_content` |
| Anthropic | Text, image, PDF, plain text document | Text, image, PDF, plain text document | Signed thinking and redacted blocks |
| Google | Text, inline or URI media | Text response and media parts | Thought signatures on thoughts, text and calls |

Availability varies by model. Unsupported encodings return `AiError.Unsupported`. Google accepts `gs://` URIs in addition to HTTP and HTTPS. Tool output containing media requires a model that supports multimodal tool results. Provider-specific uploads, dedicated image and audio generation APIs, and vendor tokenizer vocabularies remain outside this package.

Use `Thinking.Effort` for low, medium or high effort, or `Thinking.Budget(n)` to specify tokens on Anthropic and Google. Anthropic requires at least 1024 budget tokens and room below `max_tokens`. Effort maps to adaptive thinking on Anthropic. Responses requests with effort ask for summaries and encrypted replay data with storage disabled. The reasoning stream has three events. `Event.ReasoningStart(info)` opens a block, `Event.ReasoningDelta(info, text)` carries display text or signature data, and `Event.ReasoningEnd(info)` closes it. `ReasoningInfo.id` identifies the block. `Generation.reasoning` joins display text in start order. `Generation.reasoning_text()` returns `None` if there was no reasoning part and a borrowed slice otherwise. A redacted-only answer has an empty slice. `Event.ReasoningBlock` separately delivers the completed replay record for `Chat.reasoning`.

- Responses IDs have the form `item_id:summary_index`. The item ID is available separately as `info.item_id`. Each item advances through consecutive summary indices. Interleaved items can finish in any order. When storage is off, the last summary stays open until the item finishes so that `info.encrypted_content` can carry the final ciphertext. A terminal snapshot can supply absent whole summaries. It cannot repair missing suffixes of a streamed summary. Anonymous deltas on compatible endpoints are associated with the next completed item and cannot be interleaved.
- Anthropic uses decimal content indices. A signature delta carries empty text and `info.signature`. A redacted block starts with `info.redacted_data` and never contributes display text. Unsigned thinking can stream to the caller. Only signed thinking and redacted blocks are retained for replay.
- Google uses a shared counter for text and thinking runs. Each fragment retains its own `info.signature` and replay record. Chat Completions uses ID `"0"` for its reasoning field.

`Generation.append_to` preserves block order, signed text and calls for continuation. It omits protocol-specific reasoning when encoding for another protocol. Histories can contain confidential material and should stay scoped to the intended service.

Set `Options.allowed_tools` to a nonempty slice of distinct registered names. The agent checks each call against this selection before invoking its handler. `ToolChoice.Required` forces a tool on the first round, then permits a final answer. To publish a single tool, select just that name. To require a particular name while publishing the entire toolkit, set `Options.named_tool` alone. `ToolChoice.Disabled` prevents execution. Manual generation checks complete calls against the full registered toolkit by default (`ToolCallValidation.Strict`), even for a subset or disabled choice. This checks encoded parameters and skips local approval predicates. Unknown names return `AiError.UnknownTool` and invalid parameters return `AiError.InvalidToolCall`. To enforce selection and approvals before manual dispatch use [guarded mode](execution.md). Earlier argument fragments can already have reached the visitor. A failed `Chat.generate_text` rolls back the prompt. `Chat.stream_text` keeps the prompt and partial text without an invalid call.

For relay services, `Options.tool_call_validation: Some(ToolCallValidation.Deferred)` accepts undeclared local names and preserves raw arguments. Manual relay mode also skips local approval requests. Check permissions, selection, `Toolkit.validate` and approvals before any side effects. An agent always checks the toolkit, including its failure and approval policy. Hosted items keep their wire validators. Low-level `decode_stream` and `start_multi` have no local dispatch policy.

Interleaved Chat Completions arguments are assembled by call index and published in index order. OpenAI terminal payloads can supply calls and text omitted from the stream. Already streamed calls and text are emitted once.

`Usage.input` includes cache reads and writes. `Usage.output` includes reasoning. The `cache_read`, `cache_write`, `tool_input` and `reasoning` fields report the provider breakdown when available. Anthropic prompt counts add cached and uncached tokens. [Google usage metadata](https://ai.google.dev/api/generate-content) separates tool-use prompts from the main prompt and thoughts from candidate output. These counts are included in the corresponding totals. `Usage.uncached_input()` subtracts cache reads and any separately counted writes. Responses includes cache writes in uncached input. The `cache_write_uncached` field tracks that overlap when combining turns from different providers. `Usage.non_reasoning_output()` subtracts reasoning tokens. Both calculations treat missing details as zero. They return `None` if the corresponding total is missing or the components exceed it. `Usage.record` also emits nonzero detailed counters.

## Incomplete turns and pauses

`Finish.reason()` returns the normalized finish string. `Finish.complete()` is true for `Stop`, `Tools` and `Pause`. A terminal reason describes the model's decision, independently of whether HTTP transport completed.

- When the provider ends with `Length`, `Refusal` or `Unknown`, the agent stops the loop and returns the usage. Read the terminal reason from `Event.Finished` or `chat.response(index)`. Each unresolved local server call receives a JSON failure with type `execution-interrupted`, the reason string, the original call ID and `FailureOrigin.Interrupted`. A call followed immediately by an incomplete finish skips approval and execution. Earlier calls can have published results or requested approval. Client-executed calls remain with the application.
- Anthropic `pause_turn` maps to `Finish.Pause`. Eligible server calls can run, then control returns to the application. An unrecognized or missing Anthropic reason maps to `Unknown`. OpenAI Responses retains completed function calls from an incomplete output array and skips partial items.
- A disconnect before the terminal response, a malformed payload, cancellation or deadline expiry is still an error. It produces no synthesized results. A visitor failure rolls back the strict agent turn. A [chat stream](sessions.md#stateful-turns-and-persisted-sessions) can retain partial output. A rollback cannot undo external handler effects.

Agent visitors see terminal tool results before the finish event. Native chat snapshots retain finish reasons and failure origins. Portable prompts preserve the interrupted result and call ID, but have no finish field. For manual generation inspect the finish before executing proposed tools.

The [live comparison](../../../tests/effect/ai_live_tools.mjs) holds the stream open until handlers publish updates, then checks late truncation and restored history. The [interruption comparison](../../../tests/effect/ai_interrupted.mjs) tests pending calls in both streaming and buffered responses from the installed OpenAI and Anthropic adapters, including a request after chat restoration. Run `node tests/effect/ai_interrupted.mjs` for ASan or append `--miri`.

## Binding typed handlers

Use `Tool.bind` to install a declaration, a service value, its handler and an optional approval rule together. Each entry has its own argument, service, success and failure types. `Agent.run_bound` checks all offered server declarations before contacting a provider, then drives the same turn, approval and cancellation machinery as the other agent entry points.

```derp
@derive(std.codec.schema.Schema, std.codec.json.Json)
struct Lookup { pub x: u32 }

fn find_record(bias: u32, args: Lookup, context: ToolContext[u32, u32], inout output: ToolOutput)
    -> Result[ToolAnswer[u32, u32], AiError] can(Alloc, Block, Ffi) {
    if args.x == 0u32 { return Ok(ToolAnswer::[u32, u32].Failure(404u32)); }
    return Ok(ToolAnswer::[u32, u32].Success(args.x + bias));
}
```

```derp
var kit = Toolkit.new();
defer (move kit).dispose();
let tool = Tool::[Lookup, u32] {
    name: "lookup", description: Some("Find a record"), failure_mode: FailureMode.Return };
let binding = Handler::[u32, Lookup, u32, u32] {
    service: 2u32, run: find_record, ..default };
try tool.bind::[u32, u32](inout kit, binding, None);
try kit.annotate("lookup", ToolAnnotations {
    title: Some("Lookup"), read_only: Some(true), open_world: Some(false), ..default });
let usage = try agent.run_bound(inout chat, kit, options, stop, visit);
```

`ToolContext[Service, Success]` borrows the current call, declaration, cancellation token and deadline. Check cancellation while doing long work. The SDK checks it before and after the handler. `ToolAnswer.Success` and `ToolAnswer.Failure` carry owned JSON-encodable values. The SDK disposes the returned value after encoding. Derive `std.codec.json.Json` on result records for encoding. Stored result checks read public fields structurally. Use `()` for a void result, encoded as JSON `null`. A declared failure uses the tool's failure policy. An infrastructure error such as `AiError.Cancelled` aborts the round. The handler may set a model output on `ToolOutput`. An explicit override wins over the binding's optional `to_model_output` mapping. Failure discards the override. `DynamicTool.bind` and `AnthropicTool.bind` use a borrowed `JsonDoc` argument. The latter checks the provider command before execution.

Before dispatch publishes progress, success or a returned domain failure, it checks the encoded value against the wire schema. This includes refinements on ordinary records and on the wire types supplied by service codecs. An encoding error aborts dispatch with `AiError.ToolResultEncoding` even in return mode. A strict domain failure bypasses this encoding step.

Match `ToolInfo.kind` in `Toolkit.for_tools` or `context.tool.kind` in a handler. `ToolKind.User` denotes a typed local declaration and `Dynamic` denotes a discovered schema. `Anthropic(tool)` and `OpenAI(tool)` carry the exact application-handled provider declaration. Replacing the parameter codec on an Anthropic contract preserves its provider identity. `ToolKind.Provider` identifies [custom provider contracts](application-tools.md#custom-provider-contracts). Configure built-in hosted tools separately in [HostedTools](hosted-tools.md).

A handler can raise `Err(AiError.Handler(AiErrorReason.ToolConfiguration))`. In return mode the toolkit supplies the tool name and wraps the reason in a `Toolkit` failure with method `<name>.handle`. To pass through an existing [portable failure](failures.md), return `Ok(ToolAnswer::[R, F].Error(move failure))` from a bound handler or call `output.fail_ai(failure)` from a scoped handler. The latter borrows the failure. Return mode exposes the entire supplied envelope to the model and history, so include only approved data. Both paths discard model overrides and set `FailureOrigin.Handler`. Strict mode returns `AiError.Handler(reason)` and discards the envelope details. Cancellation and output limits still abort the turn.

`make_tool("Notify")` creates a tool with no arguments and a void result. Its parameters have the same closed object schema as an explicit `EmptyParams` declaration. Both accept only `{}`. OpenAI Responses and Claude reject an implicit empty record with `AiError.UnsupportedToolSchema` before sending a request. `AiError.describe` and the exported `UnsupportedSchemaError` include the tool name for safe printable identifiers up to 64 bytes and a `Tool.EmptyParams` hint. For direct calls, `Call.id` defaults to the empty string. `Toolkit.handle`, `handle_typed` and `ToolDispatch.handle` discard undeclared record fields by default. Set `parse_options: Some(ParseOptions.strict())` to reject them. Standalone `kit.validate` and guard checks default to strict parsing. Reserved keys are checked before decoding and `EmptyParams` always rejects extra fields.

`info.approval` distinguishes `ApprovalKind.Absent`, `Never`, `Always` and `Predicate`. A derived request with `Some(Approval::[A].Never)` explicitly disables approval. Passing `None` removes the setting. Use `info.approval.guarded()` to identify a declaration that requires the approval path. Constant rules need no parameter decoding.

Use `try kit.needs_approval(call, chat)` to check a rule without invoking its handler. Use `Approval.Check` for a pure boolean predicate or `Approval.When` for a fallible one with allocation, blocking and FFI capabilities. Both receive decoded parameters, the call ID and the preceding history. Each answer applies to that input alone. Use the agent or bound chat path for model calls. These paths evaluate approvals and pause before executing a guarded tool.

For direct dispatch, `kit.handle(call, options, stop, visit_result)` delivers borrowed `ToolResult` updates followed by a terminal result without appending chat history. Check `result.preliminary` before using mapped output. Both direct entry points require `Panic` to start and join the worker. Direct calls to server handlers assume the caller has already authorized execution. They skip approval predicates even for guarded tools. Never use this path to dispatch unreviewed model input. A client tool has no local handler and returns `AiError.ToolConfiguration` before decoding, corresponding to the client execution defect in Effect. Services stored in handlers must be `Sync`. Set [`Options.tool_concurrency`](execution.md#local-tools-in-parallel) to run independent calls together. Use [`ToolContext.preliminary`](execution.md#progress-from-registered-handlers) for updates from registered handlers. Use `run_parts` for scoped dependencies, or `run_parallel` for a shared `Sync` service. Bindings are local to the toolkit and never serialized.

`Toolkit.annotate` merges only supplied fields. It copies the title and a JSON object in `meta`, replacing the previous object as a unit. The title, metadata, read-only, destructive, idempotent and open-world hints are available through `Toolkit.for_tools` and `context.tool.annotations`. They do not appear in model requests or grant permission to execute a tool. The annotation accessors `is_read_only()` and `is_idempotent()` default to false. Both `is_destructive()` and `is_open_world()` default to true. For MCP, `destructive_hint()` uses the declared value or the inverse of the read-only hint, following the Effect MCP descriptor rule. `ToolInfo.id` uses the Effect tool prefix for user-defined names and the provider ID for built-in declarations. Toolkit merge replaces the binding and hints together with the declaration.

Run `node tests/effect/ai_bound.mjs` for ASan or append `--miri`. The [handler comparison](../../../tests/effect/ai_bound.mjs) exercises Effect 4.2.1 service capture, direct execution, opt-in argument tracing, streamed Claude tool requests, tool results and restored chat history.

## Deriving a toolkit

Use `kit.snapshot()` when a request needs private settings. `kit.merged(other)` keeps both inputs usable and replaces duplicate names in place, preserving their first position. `kit.merge(move other)` transfers declarations when the source is no longer needed. Derived toolkits retain their handlers, approval rules and ID generators until the last owner releases them.

For a numeric capacity supplied by the application, use `try options.with_preliminary_buffer(capacity)`. This returns a new options value and accepts positive, finite whole numbers below `usize.MAX`. Invalid numbers return `AiError.InvalidPreliminaryBuffer` before queue allocation. If direct dispatch receives a zero capacity, `kit.with_failures` also captures a defect. Read its message with `failure.defect::[SmallStr[64]](0usize)`. Leave the default unchanged for unbounded progress. A bounded queue pauses the producer until a slot opens. Stopping the direct visitor cancels and joins the handler.

Use `kit.with_tool(name, visit)` to inspect one installed declaration. An unknown name returns `AiError.UnknownTool` without calling the visitor. The visitor borrows `ToolInfo` and its `parameters` JSON. `info.is_empty_params_record()` identifies the `EmptyParams` wire type. `info.success_schema()` and `info.failure_schema()` generate owned JSON Schema buffers for the encoded results, including the wire types supplied by a service codec. Dispose each buffer after use. A missing result type returns `AiError.UnsupportedSchema`. For example, `Tool.register` supplies only the success type. Declare a contract to retain both result types and validate restored results.

`kit.annotated(name, patches)` applies a slice of `ToolAnnotations` to an independent copy. Later patches override supplied fields, including `strict` and Anthropic `defer_loading`. Explicit false survives snapshots and suppresses deferred loading on the wire. Custom `tags` are JSON objects merged by top-level key. A handler can read a tag with `ctx.tool.annotations.get::[Budget]("budget")`. Missing tags return `None`. A malformed tag returns a configuration error. Custom tags stay local and are separate from MCP `meta`.

## Reusable tool contracts

The `contract` field of a `ToolRequest` exposes the declaration used by its handler. Read `contract.name()`, `contract.failure_mode()` and `contract.requires_handler()` before binding. For a custom provider, `try contract.args_schema()` returns an optional owned buffer describing its factory configuration. A declaration with unit configuration returns `None`.

Use `try contract.client()` on a typed or dynamic tool to declare client execution. Deriving new parameter, success and failure schemas keeps the execution mode. The server contract stays available. A client contract can be a field in a request record without a matching service. The toolkit keeps its wire validators across snapshots. Use `kit.validate_result` before adding the client answer to history. Installing a server handler on that contract, dispatching it locally or converting a provider contract to a client returns `AiError.ToolConfiguration`.

For a named record graph, put `@schema(identifier = "Tree")` on the root record. A recursive field can use `LinearVec[Tree]`. Projection reserves a definition before visiting the children. Repeated uses of the same type share the definition. Different types requesting the same identifier receive distinct names such as `Tree` and `Tree_1`. References escape JSON Pointer tokens and URI fragments. A record's `@tool(description = "...")` appears in the definition. Named graphs use open record schemas and preserve native numeric bounds. Anonymous nested records stay inline unless a recursive reference needs a generated name such as `Objects_`. A supplied raw dynamic schema bypasses this projection until `set_parameters` replaces it.

For a wire record with a custom schema check, add `@tool(json_schema = true)` and implement `pub fn tool_json_schema(inout doc: JsonDoc) -> Result[(),AiError] can(Alloc)`. The callback edits the generated record body before projection or registration. The record uses the same open object schema as a named graph. A callback can also run on an annotated child of that graph. Keep validation in the record’s schema check. The [custom check example](../tests/tool_representation.derp) projects a minimum string length and tests the runtime constraint separately.

Use `Toolkit.schema_document(doc,node)` for a draft 2020-12 generator output containing `schema` and `definitions` objects. Nonempty definitions are attached as `$defs`, leaving recursive references intact. The returned schema is owned. Supply it to `DynamicTool.parameters` while the buffer is alive. For a native wire type, `Toolkit.project_schema::[T](transform)` passes a mutable schema document to a scoped callback.

Use `contract.project_parameters(transform)` to project one declaration before registration. The callback receives the tool name and a mutable JSON document. The original declaration retains its codec. A supplied dynamic schema bypasses the callback, including an explicit empty object. An unconstrained dynamic declaration without a supplied schema still runs the callback.

Inspect an unbound contract with `parameters_schema()`, `success_schema()` and `failure_schema()`. Each returns an owned JSON Schema buffer. Dispose it after use. The failure schema describes the application error alone. For a standalone wire type use `Toolkit.json_schema::[T]()`. These schemas reflect the DerpL wire types, including integer bounds and closed anonymous records outside a named graph. Direct handlers accept scalar, array and record parameter schemas. A user or custom provider declaration with `JsonDoc` accepts arbitrary JSON and exposes `{}`. A raw dynamic parameter schema passes through unchanged. A built-in native JSON adapter without a portable parameter schema reports `AiError.UnsupportedSchema`.

For a tool whose dependency changes per request, prepare a handler with `contract` and `require`. The returned `ToolRequest` borrows the declaration and the handler signature fixes all four types. Each call to `Toolkit.provide` copies a fresh dependency into the receiving toolkit. Pass a record of services for several dependencies. Create a separate toolkit for each request. No global service is installed.

```derp
let request = tool.contract::[u32]().require::[u32](find_record, None);
let hints = ToolAnnotations { title: Some("Lookup"), read_only: Some(true), ..default };
var kit = Toolkit.new();
defer (move kit).dispose();
try kit.provide(request, 2u32, [hints]);
```

`set_parameters::[Args]()`, `set_success::[ResultType]()` and `set_failure::[FailureType]()` derive another contract while keeping the original available. `map_output` records a model output transformation. Changing the success type clears that transformation. An annotation list merges in order during installation, with later values winning. Invalid metadata or a failed handler allocation rolls back the new declaration.

For a service that owns resources, use `contract.bind_owned`. The [policy example](../tests/tool_snapshots.derp) shares a label and atomic counters between the approval predicate and the handler.

```derp
let contract = tool.contract::[u32]();
try contract.bind_owned::[PolicyService](inout kit,PolicyService.make(),perform,Some(consult));
```

The contract takes ownership even if installation fails. The service must be `Send + Sync` and its destructor may use `Alloc`. Each callback borrows the same service as its first argument. The handler receives `ToolContext[(),R]` and the predicate receives the call ID and preceding chat after the decoded argument. Use `None` to skip approval. Snapshots and merged registries retain the service until their last reference is released. Restoring a chat requires a live binding. The [snapshot comparison](../../../tests/effect/ai_tool_snapshots.mjs) checks one immediate call and one resumed call with the original registries already disposed.

`DynamicTool.contract::[ResultType, FailureType]()` starts with raw parameters. Replacing them with a derived record clears the discovered wire schema while retaining `ToolKind.Dynamic`. `request.set_needs_approval(rule)` derives a binding with its own approval policy. `request.needs_approval()` returns that policy and preserves the original predicate reference. `AnthropicTool.contract::[ResultType, FailureType](mode)` retains the provider name, native configuration and beta headers. Its default argument type is `JsonDoc` with native command validation. Calling `set_parameters` on this contract explicitly replaces the native command validator with the selected application schema. Use the resulting typed approval and handler to enforce the application's constraints.

Run `node tests/effect/ai_contract.mjs` for ASan or append `--miri`. The [contract comparison](../../../tests/effect/ai_contract.mjs) exercises two request environments through four Claude HTTP exchanges per SDK. Both custom and native memory tools receive the selected arguments. The handler returns fixture values without accessing a file system.

Set `contract.annotations` to an ordered slice of `ToolAnnotations` before building a request. The contract borrows the slice. Copy the contract to use a different slice on a sibling declaration. Call `contract.with_annotations(visit)` to read the effective values before binding. Later patches replace earlier values for the same key. Application tags merge by key and a new `meta` replaces the whole metadata object. Schema setters retain the patches. A binding copies them into the registry before applying any call-site hints. Invalid metadata rolls back the new declaration. Typed service tags remain local to the request.

## Binding a record of requests

A [nested record](../tests/tool_records.derp) can combine tools whose handlers
use different service and result types. Define public `ToolRequest[D,A,R,F]`
fields on an `@view` struct. Supply a service of type `D` at each matching
field path. A field can also hold a `ToolCodec` with that service type.
Each tool then uses its own parameter, success and failure conversions.
The services can have extra fields and a different field order.

```derp
let kit = try Toolkit.bind_record::[ApplicationRequests,ApplicationServices](requested,services);
defer (move kit).dispose();
```

The traversal follows request declaration order. A later tool with the same
name replaces the earlier one in its original position. The binder resolves
all names before checking service keys, merging captured contexts or
installing codecs. Only the last declaration for each name needs those
runtime values. The service record still has to match the statically declared
request fields. See the [merged skill example](../tests/tool_services.derp)
for a replacement that changes execution from server to client. For manual dispatch,
use `Toolkit.declare_record::[ApplicationRequests](requested)`. The standard
`result.resolve_request(requested.math.accept,inout issues)` checks the tool name
and decodes that request’s result types. Use `ToolCodec.resolve` for custom
wire representations.

A single `Context` or `ToolCodec` can supply every compatible request in a nested record. A handler with a unit service can also share a group supplied with a `Context`. To keep application defaults across calls, capture the context where the requests are built. The [service example](../tests/tool_service.derp) uses a lexical `Application` effect and an explicit `ToolHandlers` value.

```derp
effect Application = ContextServices[Key,u32,3];
```

```derp
with Application = base;
let handlers = ToolHandlers::[CapturedRequests,Context[Key,u32,3]] {
    tools, captured: Application.snapshot() };
let kit = try Toolkit.bind_record(handlers,request);
defer (move kit).dispose();
```

The handler receives the captured context with the caller’s keys applied last. The codec uses the caller’s context alone for argument decoding, including approval, and for progress and terminal results. Pass an empty context to use just the captured handler defaults. Both contexts must have the same type and capacity. If their combined keys exceed that capacity, binding returns `AiError.ToolConfiguration` and releases the unfinished toolkit. Each request can have one enclosing capture. The compiler checks service types and field paths. The handler still checks which keys are present.

### Keeping tool types through a merge

Use `ToolRecord[T]` when the tool names are known identifiers. For a single field, `Toolkit.declaration_name::[T]()` provides its literal name before construction. Use it as the declaration name to keep the schema and the handler on the same key. Give each public field in the borrowed record the exact name of its tool. `make` checks the names against the declarations. Use a `ToolRequest` for each server handler and a `ToolContract` for each hosted or client declaration. Use the nested binder above for names discovered at runtime.

The [catalog example](../tests/tool_catalog.derp) replaces a boolean handler with an integer handler and adds a hosted tool. The application declares the merged record type. The compiler checks all fields, their order and the active declaration for each name. A replacement keeps its original position. Its previous handler contributes no dependencies.

```derp
let left = try ToolRecord::[Left].make(one);
let right = try ToolRecord::[Right].make(two);
let catalog = ToolRecord::[Tools].merge::[Left,Right]((left,right));
let active = catalog.tools().scale.request;
let kit = try catalog.bind(base,caller);
defer (move kit).dispose();
```

For plain requests, use a record of required fields or `()` as the service type. Binding selects each field from the caller first, then from the captured base. A caller field of an incompatible type fails at specialization. Extra fields are allowed. Check a proposed combination with `satisfies_tool_services::[Tools,Initial,Caller]()`.

For a service-dependent schema, declare `ToolServices[ScaleEnv,Bias]` as the service and call `request.mapped::[Shift,Add,Add,u32]()`. The last three types specify the wire parameters, success and failure. The handler gets its merged environment in `service.handler`. The six codec functions take only the schema service, here `Bias`. Every schema field must come from the caller. The same record can read and write [response parts](prompts.md#projecting-a-named-tool-call-or-result) without installing any handler.

Run `node tests/effect/ai_tool_catalog.mjs --miri` for the [catalog comparison](../../../tests/effect/ai_tool_catalog.mjs).

### Typed dispatch from a named catalog

Use `catalog.declare()` for a manual turn. It installs the wire schemas for each request, including mapped requests, without evaluating handlers, guards or service transforms. The result is an owned `Toolkit`. For automatic resolution, bind the record with its services.

When a choice of catalogs can give the same tool name different types, use an `@view` enum with one `ToolRecord[T]` per variant. Define a matching result enum whose variants contain the corresponding `ToolDispatch[T,O,X]` values. `Toolkit.bind_choice::[Bindings,Sources,Base,Caller](choice,base,caller)` checks the services and result types of every branch at specialization. It installs just the selected record. Match the result by ownership and dispose the selected dispatch. `matches_tool_choice` exposes the same static check. `Toolkit.declare_choice(choice)` prepares manual wire declarations without handlers. The [choice comparison](../../../tests/effect/ai_tool_choices.mjs) uses the same name for a strict multiplication and a second handler that returns its failures. Run `node tests/effect/ai_tool_choices.mjs --miri`.

For a fallible source, `ToolDispatch::[T,O,X].bind_built(source,base,caller,build)` runs the builder once. Its outer result carries the builder's own error. The inner result carries a binding error or the owned dispatch. Only handler services survive construction. The [record comparison](../tests/record_contracts.derp) checks a rejected builder followed by a successful invocation.

Use `ToolModelOptions[T,O,X,D,E]` to keep a fallible toolkit source typed through a model request. Supply the model `options` and an `acquire` function from service record `D` to `Result[ToolRecord[T],E]`. Both operations acquire once and lend the toolkit and options to a scoped callback. Use `automatic` with `chat.generate_bound` or `manual` with `chat.generate_text`. Automatic resolution returns `Union[E,ToolDispatchFailure[X]]` on error. Manual resolution returns `Union[E,AiError]`. Acquisition failures use the left branch.

`satisfies_model_services::[M,Base,Caller](manual)` and `matches_model_error::[M,F](manual)` check these projections before the toolkit loses its catalog type. Use `ToolSchemaServices[PE,PD,SE,SD,FE,FD]` for separate parameter, success and failure encoder and decoder requirements. Each mapped transform receives its own service type. For example, `encode_parameters` receives `PE` and `decode_parameters` receives `PD`. Automatic resolution checks all six against caller fields and fills handler fields from the caller or captured base. Manual resolution checks only acquisition and parameter encoding. When the caller also supplies the parameter decoder, `manual` retains the parameter codec without binding the handler or requiring any result services. If the decoder needs an unavailable service, the wire declaration remains usable and no application conversion runs. A single shared schema record supplies all directions when used in place of the six records. Use `Options` for no toolkit, `ToolRecord[T]` for an unbound manual declaration, `ToolDispatch[T,O,X]` for a bound catalog, or `ToolModelOptions` for an acquired source. An enum of alternatives must satisfy every branch. Supply an error enum with matching branch names. Each branch retains its own error type. An erased `Toolkit` can only check the service keys installed at runtime. See the [model example](../tests/tool_model.derp) and run `node tests/effect/ai_tool_model.mjs --miri`.

When the caller needs the type of each event and each strict error, give `ToolDispatch` two application enums. The [dispatch example](../tests/tool_dispatch.derp) has three handlers plus a client declaration and a hosted declaration.

```derp
enum Output {
    echo(ToolSuccess[StrBuf,StrBuf]),
    lookup(ToolOutcome[u32,u32,bool,Add]),
    inc(ToolSuccess[u32,bool]),
}
enum Rejection {
    inc(HandlerError[u32]),
    echo(HandlerError[bool]),
}
var dispatch = try ToolDispatch::[Catalog,Output,Rejection].bind(catalog,base,caller);
defer (move dispatch).dispose();
```

`matches_tool_dispatch::[Catalog,Output,Rejection]()` checks the names and payload types at specialization. Each server request contributes one output. A strict handler supplies `ToolSuccess[Domain,Wire]` and a matching rejection variant. A returning handler supplies `ToolOutcome[Success,Failure,EncodedSuccess,EncodedFailure]`. Use `()` for the rejection type when all handlers return failures. Client and hosted declarations have no handler variant. Binding checks the actual policies before exposing the registry.

`dispatch.handle(call,options,stop,visit)` lends the wire event and the named output to the visitor. The event carries progress, call ID, failure origin and model output. Each application payload travels separately from its encoded value, so a lossy encoder needs no inverse for direct dispatch. Both representations must fit the event budget. The dispatch owns the values through the callback and releases them on visitor failure as well as success.

`dispatch.run` lends the checked toolkit to a model operation such as `chat.generate_bound`. Both methods return an owned `ToolDispatchFailure` on error. Read `cause()` first. Use `rejection(index,visit)` for a strict handler failure, or `with(index,visit)` for raw diagnostics including encoding failures. The visitor receives the original identity of each rejected call. Some system failures have no records. Dispose the failure after inspection.

For stored results, `codec.strict_result(request,item,inout issues)` returns a `StrictToolResult` with the application types. Use `request.wire_contract(codec).strict_result(item,inout issues)` for the wire types. Both require a matching strict declaration and a terminal item. They accept application failures and denied or interrupted execution. An AI error envelope fails the strict projection. Use the general `resolve` method to inspect an imported envelope regardless of the declaration policy.

`ProviderTool.with_config` lends a contract built from a typed configuration record and an optional failure policy. The factory must have no existing raw arguments. Only a handler-backed factory accepts an explicit policy. The configuration record must omit the reserved `failureMode` key. A registry built in the callback owns the encoded configuration and schema after the callback returns. `contract.kind().markers()` reports the same tool, dynamic and provider identifiers as the installed descriptor.

Run `node tests/effect/ai_tool_dispatch.mjs --miri` for the [Effect comparison](../../../tests/effect/ai_tool_dispatch.mjs).

### Building handlers and selecting services

`ToolHandlers.with_built` takes the application snapshot before running the builder. The builder can use its own capabilities and error type. It runs once and returns a record of requests. A failure goes directly to the caller. On success, the second callback borrows the record and snapshot together. It can bind them repeatedly with different caller contexts. A bound toolkit owns its installed declarations and can outlive that callback.

The [builder example](../tests/tool_builders.derp) uses an application context with three slots and a typed `Bias` key. The builder can read it before choosing the handlers.

```derp
let result = ToolHandlers::[Requests,Context[Key,Value,3]].with_built::[AiError,()](
    App.snapshot(), |services| {
        let n = try bias().read(services) else |e| return Err(AiError.ToolConfiguration);
        ensure(n > 0u32,AiError.ToolConfiguration);
        return Ok(Requests { hosted,sum: keyed,strict: left,query: right });
    }, |handlers| exercise(handlers,inout out));
```

Use `request.from_service(key)` for a handler that needs a single typed value. `Toolkit.bind_record` reads the key from the merged context. A missing key or a value of the wrong variant rejects the binding before execution. A record can also include a hosted or client `ToolContract` without a service field. Only a declaration that requires no local handler can be bound this way. Manual declaration accepts unbound requests and contracts.

For a request whose service is a `Context`, use `request.annotate(key,value,equal)` to derive a request with one typed tag. The first call supplies the comparison function for the local context. Later calls preserve that comparison and replace any value at the same key. Use `request.annotate_merge::[Key,Value,3](patch)` to merge a complete context. Read the resulting optional context on `request.service_annotations` or `ctx.service_annotations`. These tags share the service context’s type and capacity and have independent contents. They can hold copyable functions. Caller overrides and schema codecs cannot change those annotations. Snapshots retain the bound tags. Generic registry inspection exposes the portable `ToolAnnotations` fields and JSON tags.

When a handler needs several services, use `request.add_dependency(first).add_dependency(second)` and pass the result to `Toolkit.bind_record`. This checks every typed key against the captured context overlaid with the caller’s services. A missing key or incorrect variant rejects the binding before execution. The handler retains the whole context. You can apply `annotate` and `annotate_merge` after adding dependencies. An annotation with the same key cannot satisfy a missing dependency. `request.from_service(key)` supplies only the selected payload to a handler whose parameter has that payload type. Manual declarations require no environment.

Run `node tests/effect/ai_tool_builders.mjs --miri` for the [Effect comparison](../../../tests/effect/ai_tool_builders.mjs).

## Service-dependent tool schemas

Use `ToolRequest.provide_codec` when a service translates between provider JSON and handler values. The request names the handler types. `ToolCodec[Transform, Services, Params, Success, Failure]` names the transformation implementation, its copyable `Sync` service record and three wire types. The toolkit advertises the JSON schema of `Params`, which must describe an object. A typed Anthropic contract keeps the native tool identity.

Use `contract.declare_codec(inout kit,codec)` to retain the parameter codec for manual generation without installing a handler. A wire-only declaration from `request.wire_contract(codec)` carries no application transforms. Every installed codec supplies both parameter directions, including codecs used for automatic dispatch.

OpenAI Responses uses the strict provider schema for offered typed tools, including a `DynamicTool` with `set_parameters`. A tool’s `strict` annotation overrides `strict_json`, which defaults to true. For example, a string record in `env` travels as an array of numbered key and value pairs. On a completed call the provider restores the record, then an installed codec decodes the application argument and encodes it back into ordinary wire JSON. Manual calls, approval checks and handlers see this encoding. Stream deltas and duplicate checks use the original provider bytes. Schema failures leave the original arguments for the toolkit’s validation policy. Raw dynamic schemas, explicitly projected schemas and non-strict tools bypass this conversion. The [Responses fixtures](../tests/openai_responses.derp) cover records, service-dependent encoders and strictness overrides.

The [complete example](../tests/tool_service.derp) receives `{"x":1}`, adds a request-specific offset and passes an integer to the handler. Its success and failure encoders use different fields and offsets. The same success encoder runs on each preliminary update.

```derp
let tool = Tool::[u32, u32] { name: "inc", description: Some(""), failure_mode: FailureMode.Return };
let request = tool.contract::[u32]().map_output(visible).require::[Services](compute, Some(Approval::[u32].When(guard)));
let codec = ToolCodec::[Transform, Services, Add, Total, Rejection] { service: services };
try request.provide_codec::[Transform, Add, Total, Rejection](inout kit, codec, []);
```

Define the following static functions on `Transform`. Each borrows the service record and its input, returns an owned `Result[Output, SchemaErr]` and can use `Alloc`. Use the same ownership conventions as for `ToolAnswer`. The toolkit disposes intermediate values. The record can contain independent settings for each direction.

| Function | Input | Output | Used by |
| --- | --- | --- | --- |
| `decode_parameters` | Wire parameters | Handler argument | Validation, strict Responses normalization, approval predicate and execution |
| `encode_parameters` | Handler argument | Wire parameters | Constructing a call and normalizing strict Responses arguments |
| `encode_success` | Handler success | Wire success | Progress and final success |
| `encode_error` | Domain failure | Wire failure | Returned handler failures |
| `decode_success` | Wire success | Handler success | Stored or received result |
| `decode_error` | Wire failure | Domain failure | Stored or received failure |

`Call.arguments` and `ToolResult.encoded_result` stay in wire form. Use `codec.decode_parameters::[A](call)` or `codec.resolve::[R, F](item, inout errors)` to obtain owned values. Dispose the latter as a `ResolvedToolResult`. `kit.validate`, `kit.validate_result` and `kit.validate_part` run the registered decoders without invoking a handler. The result decoder checks AI errors before application failures and tries execution decisions last.

Guard predicates see the decoded argument. A resumed approval decodes the original bytes with the current binding. A denial skips the handler. Keep transformations repeatable since validation, approval and execution can occur separately. For a terminal success, the mapper sees the handler value after encoding succeeds. A handler override takes precedence. Progress and failures have no mapping. Only encoded terminal results and their optional model output enter history.

A structural parameter failure identifies the tool, the `Toolkit` component and the tool’s `.handle` method. When a schema issue is available, the description includes its first path, for example `["items"][0]["name"]`. The diagnostic owns its text and omits the input value. Returning handlers publish the error as a failed tool result. Use `Toolkit.with_failures` to inspect the diagnostic after strict dispatch rejects the call.

A rejected parameter transformation follows the tool's failure mode. Rejected result encodings abort with `AiError.ToolResultEncoding`, including discarded progress from a collected or approved call. A rejected result decoder reports `AiError.InvalidToolResult` with a transformation issue. Allocation errors propagate separately. Strict domain failures propagate as `AiError.ToolFailed`. Use `Toolkit.with_failures` to retain their application values. Service values belong to the binding and are never saved with a chat.

Run `node tests/effect/ai_service_codec.mjs --miri` for the [Effect 4.2.1 comparison](../../../tests/effect/ai_service_codec.mjs).

### Per-direction schema services

The [service key example](../tests/tool_services.derp) uses separate contexts for dispatch and for reading the result. Its handler takes a `Context` and the schema transforms take individual service values.

```derp
let dispatch = request.service_codec::[Convert,Add,Total,Code](forward);
let reader = request.service_codec::[Convert,Add,Total,Code](reverse);
let wire = request.wire_contract(dispatch);
let required = request.add_dependency(number(Key.Factor)).add_dependency(enabled());
let kit = try Toolkit.bind_record(required,dispatch);
defer (move kit).dispose();
```

Here `forward` must include both handler keys unless a `ToolHandlers` snapshot supplies them. The wire contract derives its parameter, success and failure types from the codec. It retains the tool name, kind, provider configuration and failure mode. Its schema accessors work before installation. The original handler and output mapper stay on the application request.

Define six static service selectors on `Convert`. Each returns a `Service` whose payload type matches the first argument of its transform. Several selectors can return the same key.

| Selector | Transform | When its key is needed |
| --- | --- | --- |
| `parameters_decoder()` | `decode_parameters` | Dispatch, approval and strict Responses normalization |
| `parameters_encoder()` | `encode_parameters` | Constructing a call and normalizing strict Responses arguments |
| `success_encoder()` | `encode_success` | Progress and final success |
| `failure_encoder()` | `encode_error` | Returning an application failure |
| `success_decoder()` | `decode_success` | Reading success or progress |
| `failure_decoder()` | `decode_error` | Reading a domain failure |

Model requests check installed service codecs before contacting the provider. Use `codec.check_model_services(resolution)` to perform the same check explicitly. `ToolResolution.Manual` checks the parameter encoder alone. `ToolResolution.Automatic` checks all six directions, including stored failures of strict tools. This check is separate from handler installation. Fixed service records supply their fields at specialization.

Binding checks the caller’s parameter decoder and success encoder keys. Return mode also checks the failure encoder. A missing key or wrong variant returns `AiError.ToolConfiguration`. Captured handler services never satisfy codec requirements. Reverse operations check their own keys when invoked. A dispatch-only binding can execute a tool but cannot validate stored values requiring absent decoder keys. Supply those keys in the installed codec when using `kit.validate_result`.

Use `reader.output(request,item,inout errors)` in a direct dispatch visitor. It infers the application result types from the request and validates the tool name, mode, origin and preliminary flags. It decodes the wire value, so a lossy transformation can change the recovered application value. For restored history use `reader.resolve::[R,F](item,inout errors)`. Re-encode a borrowed result with `dispatch.encode_result::[R,F](result)` or `encode_resolved_tool_result(result)` for a plain result. Both return owned JSON buffers. AI errors and execution decisions bypass application encoders. Execution decisions preserve the reason, including an empty string, and are excluded from direct handler output.

Run `node tests/effect/ai_tool_services.mjs --miri` for the [focused comparison](../../../tests/effect/ai_tool_services.mjs).

## Collecting a handler stream with separate services

Use `Toolkit.handle_scoped` for one authorized server call when the collector supplies its own services. Pass a `ToolHandlers` containing the request and its captured context. The codec carries the opening caller's context.

```derp
let handlers = ToolHandlers::[ToolRequest[Context[Key,u32,3],u32,u32,u32],Context[Key,u32,3]] {
    tools: request,captured
};
let codec = request.service_codec::[ReadNumber,NumberWire,u32,u32](outer);
let outcome = Toolkit.handle_scoped(handlers,codec,call,options,stop,|stream| {
    return stream.collect(collector,|item,value| visit(item,value));
});
```

Opening checks the parameter decoder and decodes the call with `outer`. The handler starts with captured services overlaid by `outer`. A strict parameter error fails before the callback runs. Return mode delivers a parameter failure through the stream.

`HandlerStream.collect` encodes progress, success and returned domain failures using only `collector`. The visitor borrows the original typed value alongside the encoded event. A successful result mapper runs after encoding unless the handler supplied model output. Each retained value and encoded event must fit `options.max_event_bytes`.

The stream stays inside the callback. A second collection fails with `AiError.InvalidRequest`. Leaving without collecting or stopping early cancels the worker and joins it before the scope returns. Handlers doing blocking work should observe `ctx.stop`. Dispose the owned `ToolRunFailure` on error.

Run `node tests/effect/ai_tool_collection.mjs --miri` for the [two-context comparison](../../../tests/effect/ai_tool_collection.mjs) and [lifetime tests](../tests/tool_collection.derp).

## Recovering strict tool errors

Use `kit.handle_typed(request,call,options,stop,visitor)` when the caller needs both the application value and the encoded event. The visitor borrows a `ToolResult` and a `HandlerOutput[R,F]`. Match `Preliminary(value)` for progress, `Final(value)` for successful completion and `Failure(error)` for a terminal failure in return mode. The error carries its origin. The request supplies the name, failure policy and result types. Pass the declaration used to bind the handler.

The worker copies values field by field into a private buffer bounded by `options.max_event_bytes`. Numeric fields preserve their bits, including nonfinite values. Owned strings preserve their bytes. JSON documents use their serialized form. Application values must be reconstructible owned data. Borrowed references and object identity cannot cross this boundary. A lossy provider codec can encode an integer as a boolean while the visitor still receives the integer. No output decoding service runs. The [dispatch comparison](../../../tests/effect/ai_tool_typed.mjs) exercises two progress events with a buffer of one, terminal results, strict rejections and caller service overrides.

If you only have the wire event, use `item.output(request,inout issues)` for a plain tool or `codec.output(request,item,inout issues)` for a service codec. These return an owned `HandlerOutput` reconstructed from the wire value. Dispose it after use.

Use `ToolAnswer.Invalid(issue)` to report a handler result validation problem. It takes ownership of a UTF-8 `StrBuf`. The SDK includes the issue text in an `InvalidToolResultError` with result origin. Return mode exposes the description to the model. Include only information appropriate for that audience.

Use `kit.with_failures::[T](|bound| ...)` around one direct call, chat turn
or agent run that returns `Result[T,AiError]`. The callback receives the
bound toolkit. The outer error owns the top-level `AiError` in `cause`
and the reasons captured before workers joined. Dispose it after use.

A handler that runs an `Exit[R,E,D,N]` can return
`ctx.answer_exit::[F,E,D,N](inout output,move exit,|e| Ok(e))` when `F` and
`E` are the same type. Supply a conversion to create an owned application
failure when they differ. Success transfers the result to the normal encoder.
Strict capture records each failure with its own stack and handler origin.
Return mode publishes only the first recoverable failure. If the cause
contains a defect, return mode promotes any typed errors to defects and
publishes no result.

`try error.reasons::[N]()` on `ToolRunFailure` or `ToolDispatchFailure` gives
a `Cause[usize,usize,N]`. Each call contributes one contiguous group in
completion order, including repeated reasons. Choose room for the whole
group of calls. Insufficient capacity returns `CauseError.Full` and leaves
the owner intact. Inspect `cause.reason_context(i)` for the stack. A
`Fail(index)` identifies a rejection, a `Die(index)` identifies a private
snapshot read with `try error.defect::[D](index)`, and `Interrupt` retains
its sender. For a promoted error use the original `E` as the defect type.
Each snapshot must fit `max_event_bytes`. A failed capture discards the
entire group for that call.

When a direct visitor returns `AiError.Cancelled`, the worker sees the stop
on `ctx.stop`. Pass the exit after its interruption finalizers to
`answer_exit`. Only the cleanup defects survive cancellation, in order.
The direct call reports `AiError.ToolFailed` after joining if cleanup
produced defects. The [handler tests](../tests/tool_causes.derp) exercise
both direct cancellation and cancellation by a failing sibling.

`try error.handler_error(index,request,inout issues)` checks the requested name and returns an owned `HandlerError`. Only strict calls expose a rejection through this accessor. `Failure(value)` holds an application error from the handler. `Parameters(error)`, `Handler(error)` and `Result(error)` hold an `AiFailure`. Parameter and result envelopes must name the tool and carry the corresponding validation reason. Use `origin()` to read the phase in either failure mode. The collector remembers which channel supplied the value even when an application record resembles an AI error. Dispose the returned value. Infrastructure failures can have no entry, so check `error.len()` first.

For each index below `error.len()`, `error.with` lends a `ToolResult` with
the original call ID, name and failure origin. For a strict domain rejection with a JSON diagnostic,
decode the application failure type with
`entry.decode::[F](inout issues)` or use `entry.resolve_request(request,inout issues)` for a plain declaration.
Even when the request uses a service codec, these are application values.
Strict errors bypass the provider's error encoder and stay out of chat
history. The [direct and collected checks](../tests/tool_service.derp)
exercise that distinction with an intentionally failing encoder.

Strict parameter errors and raised AI reasons retain an AI error envelope.
For an unknown name, direct lookup captures a `ToolNotFoundError` with the
available tool names and no failure origin. A result encoding error aborts in either mode. The envelope's
`reason.toolResult` preserves the value that failed to encode, including a
preliminary update. Infrastructure errors can leave the rejection list empty.

Use `handler_error` or `ToolDispatchFailure.rejection` to read the private copy of a strict domain failure. When the failure has no JSON representation, the raw entry has `json == false` and an empty payload. The private copy must fit the event byte limit. The provider codec
only operates on the declared wire types. See the [billing example](../tests/tool_service.derp).
Without capture a strict domain rejection returns `AiError.ToolFailed`.

## Validating stored tool results

Use `Tool::[EmptyParams, u32]` for a no-argument operation. The declared parameters accept only `{}`. Arrays, null and unknown properties fail validation. In return mode an invalid request produces a parameter error without calling the handler.

For a borrowed `ToolResult` in an event or `chat.for_tool_results`, use `try kit.validate_result(result, inout errors)` to check its JSON against the binding selected by name. This works after the chat has been restored and the toolkit has been rebuilt. The method performs no handler execution or approval check. An unknown name returns `UnknownTool`. Use `contract.declare(inout kit)` to retain the success and failure validators without installing a handler. Plain declarations without result validators report `ToolConfiguration`.

For a standalone failure payload, call `contract.decode_failure(encoded, options, inout errors)`. The contract supplies the application type and the same union order as stored results. Pass `ParseOptions { ..default }` to drop extra application fields or `ParseOptions.strict()` to reject them. Dispose the returned result.

For application code that needs a typed value, `try result.resolve::[SuccessType, FailureType](inout errors)` returns an owned `ResolvedToolResult`. Release it with `(move resolved).dispose()` or consume the payload in a match. Successes decode against the success type. Failures use this order.

1. A validated AI error envelope becomes `Error(AiFailure)`. The owned value preserves the entire encoded error, including provider metadata and usage. Inspect `failure.cause()` for any of the 19 standard reasons. The original JSON stays on `result.encoded_result`.
2. The declared failure type is tried next. A matching application record wins even if its type string resembles a denial or interruption.
3. The two execution decisions decode to `Denied(reason)` or `Interrupted(reason)`. The SDK removes any diagnostics produced by the failed application branch while keeping earlier caller diagnostics.

Direct text without an encoded JSON value cannot be decoded by this API. DerpL uses strict record validation, including excess fields. A native snapshot preserves the recorded origin. Portable chat import infers parameter and result origins from supported envelopes.

Run `node tests/effect/ai_tool_codec.mjs` for ASan or append `--miri`. The [schema comparison](../../../tests/effect/ai_tool_codec.mjs) exercises Effect 4.2.1 `Response.ToolResultPart` and `Tool.failureResultSchema`, a mixed batch over streamed Claude HTTP, the next request and both history formats.

## Discovered and client tools

`DynamicTool.register` copies a JSON Schema object discovered at runtime. It rejects malformed JSON, including trailing content. OpenAI, Anthropic, Chat Completions and Google receive the schema unchanged. This matches the raw-schema branch of Effect 4.2.1 for OpenAI and Anthropic. Google uses `parametersJsonSchema` rather than the older Effect 3 adapter's OpenAPI conversion. The handler receives a safely parsed JSON value and enforces the raw schema itself. For schemas known at compile time use `Tool[A, R]` for derived validation.

```derp
let lookup = DynamicTool { name: "lookup", description: Some("Search the catalog"),
    parameters: discovered_schema, failure_mode: FailureMode.Error };
try lookup.register(inout kit);
try kit.configure("lookup", ToolSettings {
    execution: ToolExecution.Server, strict: Some(false), defer_loading: Some(true) });
```

Claude uses the structured output codec for strict typed tools. Optional fields become required nullable properties and record values travel as key-value entries. Completed calls reverse this mapping before validation, approval and dispatch. Invalid arguments remain available to the toolkit's failure policy. Use a `ToolCodec` to convert a wire value such as a date string to an application type. Dynamic tools keep their supplied JSON schema.

Non-strict Claude declarations preserve constraints and nested schema references. Optional fields can retain DerpL's nullable `anyOf` representation. Use `EmptyParams` for an argument-free tool. An empty derived record returns `AiError.UnsupportedToolSchema`. A recursive strict schema returns `AiError.RecursiveToolSchema` before dispatch. Both export as `UnsupportedSchemaError` with the tool name when safe. The recursive diagnostic identifies the restriction in `AnthropicStructuredOutput`.

`Toolkit.configure` replaces a declaration's settings. A per-tool strict flag overrides the request default only for models supporting that field. Anthropic receives `defer_loading` only when enabled. `Toolkit.for_tools` exposes the current declarations, schemas and settings as borrowed views in declaration order. Use `info.is_client_executed()` to check the execution setting. `kit.export_json()` returns an owned JSON summary with the toolkit ID and tool names in the same order. It excludes services and handlers. `kit.merge(move other)` consumes the source. Conflicts replace the earlier definition, guard and settings in place. New names retain source order. Registration inside a single toolkit still rejects duplicates.

Omit `parameters` for an unconstrained input. The [schema comparison](../../../tests/effect/ai_tool_schema.mjs) shows how this differs from passing the literal `"{}"`. Only the latter bypasses `kit.transform_schemas`. Its callback receives each typed or unconstrained function's name and mutable JSON schema. The returned kit owns the edited declarations, skips automatic provider rewriting and retains the original handler codecs. A failed projection leaves the source usable. `ToolInfo.description` preserves the declared option. If omitted, `info.get_description()` falls back to the parameter record's `@tool(description = "...")` annotation. An explicit `Some("")` keeps an empty description. A description inside raw JSON Schema stays in that schema.

`ToolKind.markers()` exposes the category of a registered tool. `ToolMarkers.read(doc, Some(node))` checks whether marker properties exist on an imported object, even when their values are null or false. Pass the result of `doc.obj_get` directly to inspect an optional descriptor. A missing descriptor has no markers. Always dispatch through a locally bound toolkit.

For unrestricted JSON outcomes, use `dynamic.contract::[JsonDoc,JsonDoc]()`. Each document projects to the empty JSON Schema. The handler borrows its input and any progress value. Return a separate owned document for success or application failure. The toolkit serializes its root, including a scalar or null, and releases it after use. `item.output` and `failure.handler_error` recover owned values. Dispose the enclosing output or error when done. Use a specific failure type if the application has a narrower schema.

Use `DynamicValue[T]` when a dynamic handler can also return a native value. Its success schema remains `{}`. Return `Json(doc)` for any owned JSON document, or `Native(value)` for the application value. The toolkit accepts booleans, integers, finite floats and `StrBuf` directly. Other native types fail with `ToolResultEncoding` before publication. For example, a native `DateTime` is rejected while a document containing an ISO string succeeds. The captured error describes the date in UTC. To publish dates as strings automatically, declare a result codec.

An in-process `PartSource` can borrow a parameter record with `frame.call_value(id, name, args)`. The frame checks top-level floating-point fields before serialization. For automatic server calls, a non-finite value follows the tool's parameter failure policy and the handler never runs. The in-memory `Call.non_finite` retains the first such field's zero-based declaration index and original number. JSON arguments, traces and exported history use `null` for these fields. Pass the original call to the toolkit to preserve the rejection even for nullable schemas. Manual and client calls reject these inputs. Nested values use the ordinary strict JSON encoder. Wire providers continue to use `frame.call` with valid JSON.

Run `node tests/effect/ai_tool_native.mjs` to [compare both parameter failure modes and the dynamic date error](../../../tests/effect/ai_tool_native.mjs) with Effect 4.2.1.

A dynamic request can also use `JsonDoc` as its codec’s wire parameter type. This replaces any discovered parameter schema with an unconstrained one. Input still passes through `parse_tool_json` before the application decoder receives it. The [array example](../tests/tool_unknown.derp) converts arbitrary JSON to a boolean and encodes the boolean back to an array or null.

Run `node tests/effect/ai_tool_unknown.mjs --miri` for the [dynamic result comparison](../../../tests/effect/ai_tool_unknown.mjs).

Use `kit.handle_dynamic::[ResultType](call, inout output, handler)` inside an agent handler. It supplies a scoped `JsonDoc` and mutable `ToolOutput`, serializes the typed success and supports an explicit model output. `DynamicTool.register_guarded` takes `Approval[JsonDoc]` for the same approval flow as derived tools. For automatic dispatch use `DynamicTool.bind` and `Agent.run_bound`. Bind the toolkit again after restoration.

A tool with `ToolExecution.Client` is advertised normally. Both sequential and parallel agents leave its execution and approval policy to the client. A mixed turn runs eligible server handlers once and returns the usage so far. Inspect `chat.for_client_calls(kit, visitor)`, then call `chat.answer_client::[R](kit, id, result)` outside the visitor. The latter accepts only unanswered client IDs from the latest turn. Run the agent again to continue. Earlier calls to the agent return `AiError.Incomplete` without sending a request. Restore the same toolkit settings with a saved chat, since execution policies and handlers are not stored in snapshots. Low-level manual generation and prompt construction leave result correlation to the caller.

Use `parse_tool_json` for JSON values crossing a tool boundary. It returns an owned `JsonDoc`. Malformed input produces `AiError.ToolParameters`. A forbidden key produces `AiError.ForbiddenPrototype` with the message “Object contains forbidden prototype property”. Dispatch treats both as parameter validation failures. It checks decoded keys in nested objects and arrays, including Unicode escapes, while allowing ordinary string values and standalone `prototype` properties. A repeated decoded key keeps its last value in its first slot. Array-index property names from 0 through 4294967294 enumerate in numeric order before other names, including inside arrays. The key check and the handler see the same selected value. Numeric spelling is preserved for typed decoding. The DOM nesting limit is 64. Direct calls to dynamic tools accept any JSON value. Model function calls still follow the provider protocol.

OpenAI Responses and streamed Claude calls validate encoded JSON before delivering the final call, even with deferred schema validation. A Responses function call can finish with an arguments snapshot that extends the streamed prefix. The final call carries the full value. A conflicting prefix fails with `InvalidResponse`. A consumer can see argument deltas before a parse failure and must wait for the final call before executing a tool. The [argument comparison](../../../tests/effect/ai_arguments.mjs) compares 14 values with Effect's parser and exercises malformed and valid arguments over 12 HTTP exchanges per SDK.

The [dynamic tool comparison](../../../tests/effect/ai_dynamic.mjs) exercises both Effect 4.2.1 clients and DerpL over four HTTP exchanges per SDK. It compares all dynamic declarations, the typed sibling's name and strictness, server and client results, and the change from required to automatic selection after snapshot restoration. Run `node tests/effect/ai_dynamic.mjs` for ASan or append `--miri`.

## Agent Skills

A `Skill` owns its instructions, frontmatter and supporting files in memory. Load an existing package with `Skill.from_files`. Use `Skill.make(frontmatter_json, instructions, files)` when the application already has parsed metadata. In that case the file list contains only supporting files.

```derp
let files = [
    SkillFile { path: "SKILL.md", content: markdown, ..default },
    SkillFile { path: "assets/icon.png", content: png, binary: true },
];
let skill = try Skill.from_files(files[..]);
defer (move skill).dispose();
let snapshot = try skill.export_json();
defer (move snapshot).dispose();
let loaded = try Skill.from_json(snapshot.as_slice(), 1048576usize);
defer (move loaded).dispose();
try loaded.to_files(|file| save(file.path, file.content, file.binary));
```

Here `save` is an application callback returning `Result[(), SkillError]`. Its input slices are borrowed only during the call. The entry point is emitted first, followed by supporting files in insertion order. A failure stops traversal. Binary files use the Effect JSON codec's `{"base64":"..."}` representation. The JSON input limit applies before parsing. File-based loaders should limit total input at the application boundary.

Use `skill.name()` and `skill.description()` in the selection UI. Read arbitrary validated metadata through `skill.inspect`. An application can expose `skill.instructions()` from a selected tool handler and separately look up a supporting resource with `skill.file(path)`, which returns optional borrowed bytes and a binary flag. Loading the package grants no tool access. It never follows paths on disk, runs programs or includes supporting files in a prompt. Absolute paths, drive prefixes, backslashes, empty segments, dot segments, duplicates and a second `SKILL.md` fail. Resource names are length-delimited map keys and may contain NUL. Reject such names before passing a key to filesystem APIs. The caller owns any filesystem isolation, including how it handles symlinks.

Use `Skill.decode_frontmatter(json)` to check a standalone object before packaging files. Dispose the returned `JsonDoc` after reading it. This applies the same name syntax, UTF-16 description and compatibility limits, string-valued metadata and optional license and allowed-tools checks as package construction. Extra JSON fields survive a round trip.

`Skill.from_files` reads UTF-8 bytes with an optional BOM, accepts CRLF and preserves the instruction body after removing at most one separator line. The frontmatter reader accepts Effect 4.2.1’s JSON-valued rows, block mappings, compact and indentless sequences, multiline flow collections, comments, multiline quoted values, multiline plain descriptions and literal and folded blocks. It decodes YAML double-quoted escapes, hexadecimal and octal integers, signed decimals and exponents. Flow sequences accept single mapping pairs such as `[flag: true, mode: fast]`. Flow mapping keys can omit a value, which becomes null. Plain keys resolve through the core schema before conversion to strings. Quote keys to preserve their spelling. A line break inside a quoted value or a plain flow value folds to a space. Blank lines preserve paragraph breaks. In double quotes a trailing unpaired backslash joins the next line without a space. YAML infinities and NaN become JSON null. Rendering orders array-index keys numerically before other fields, including inside nested objects.

Block scalars accept one indentation digit from 1 to 9 and a chomping indicator in either order. The reader accepts a single YAML document with an optional `...` end marker. A `%YAML 1.2` directive requires a start marker. Use `--- # begin` or `--- {name: read, description: Read}` inside the header because a bare `---` closes the Markdown frontmatter. Other versions and directives fail. The [focused comparison](../../../tests/effect/ai_output_contracts.mjs) checks both successful and rejected files.

Values can carry an anchor and a core tag in either order. The tags `!!str`, `!!int`, `!!float`, `!!bool`, `!!null`, `!!seq` and `!!map` check the corresponding scalar or collection. A later alias copies the completed JSON value of the most recent matching anchor. Unknown and recursive aliases fail. The total alias expansion budget is 1 MiB per document. The parser limits nesting to 64 levels. An unquoted `<<` key merges one mapping or a sequence of mappings. Earlier sources win, and explicit fields override merged fields in either order. The document may copy up to 100,000 keys. A quoted `"<<"` stays an ordinary key. Duplicate merges, non-mapping sources and tags on keys fail. Use `Skill.make` for preprocessed documents outside this subset. Very large numbers may lose precision.

Run `node tests/effect/ai_record_contracts.mjs --miri` for the [cross-module comparison](../../../tests/effect/ai_record_contracts.mjs). It checks named tool construction, approvals, failure decoding, argument formatting, decision images, response timestamps, prompt issues and frontmatter.

Run `node tests/effect/ai_skill.mjs` or append `--miri`. The comparison uses the installed Effect frontmatter and Skill schemas, the file and JSON codecs, and a merged catalog with client tools and a service-backed handler. The DerpL test activates one through a typed tool and checks the resulting OpenAI request without sending supporting notes.
