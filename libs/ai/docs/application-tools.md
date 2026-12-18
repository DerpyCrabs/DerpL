# Application tools

## Custom provider contracts

Use `ProviderTool` to describe a tool for your own adapter. The four contract types describe the factory configuration, call parameters, success and failure. Configuration is checked once when building the contract. The call decoder runs for each invocation.

```derp
let provider = ProviderTool {
    id: "acme.lookup", name: "Lookup", provider_name: "query",
    requires_handler: true, args: Some("{\"depth\":3,\"failureMode\":\"return\"}")
};
let contract = try provider.contract::[LookupConfig,ProjectionArgs,u32,u32]();
let request = contract.require::[u32](provider_lookup,None);
try kit.provide(request,4u32,[]);
```

The [complete example](../tests/tool_schema.derp) defines the records and handler, replaces the three call schemas, applies annotations and checks approval. Use `()` for absent configuration or for void call parameters encoded as `null`. The handler failure mode defaults to `FailureMode.Error`. When `requires_handler` is omitted or false, install the hosted contract with `try contract.declare(inout kit)`. It supports parameter and result checks and rejects a local handler. A [part provider](generation.md#portable-prompts-on-a-part-model) can emit `frame.provider_call` and `frame.provider_result` for this contract. The [generation and replay example](../tests/tool_upstream.derp) checks success, failure and invalid payloads.

Inspect `ToolInfo.id`, `provider_name`, `requires_handler`, `args` and `args_schema` inside `kit.for_tools`. The toolkit owns copies of the configuration and schemas. Built-in HTTP writers report `AiError.Unsupported` for custom provider declarations. Supply the wire protocol in your adapter.

Use `try kit.names()` for an installed toolkit or `try NameMapper.from_tools(specs)` for a slice of provider declarations. Dispose the returned mapper after use. `for_names` visits application names and their wire names. `for_provider_names` visits the reverse mapping. Each direction keeps the first position and the last value for a repeated key. Read a scoped name with `names.custom_name::[bool](wire, |name| slice_eq(name,"Lookup"))` or use `names.provider_name` in the other direction. Unknown names pass through unchanged.

## OpenAI application tools

Use `OpenAiTool.ApplyPatch`, `OpenAiTool.LocalShell` and `OpenAiTool.Shell` with OpenAI Responses. Each has an SDK name, a distinct wire name and a native declaration. Register a policy with `tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always))`. The library provides no executor, filesystem access or sandbox. Treat every proposed action as untrusted. A caller controls what happens after approval.

`tool.accepts(doc, node)` checks the native parameter shape. ApplyPatch requires a matching call ID and a create, delete or update operation. LocalShell carries an argument list and string environment. Shell carries commands and two required nullable limits. `tool.accepts_result(doc, node)` checks the corresponding success shape, including timeout and exit outcomes. A bound handler receives a borrowed `JsonDoc` and returns a JSON-encodable record. In `Agent.run_parts`, use `tool.handle::[R](call, inout target, |doc| ...)`. The SDK checks the encoded result before publishing it. Failure mode controls how tool-domain errors reach the model.

Use `try tool.decode_local(call)` for an owned copy of the handler input. Dispose the returned document after use. This checks the call name and patch ID, drops excess fields from the record and nested action or operation, and keeps arbitrary environment variable names. Delete operations discard a supplied diff. Approval predicates and handlers use this same projection. These tools have no provider-defined failure payload, so `accepts_failure` always returns false. Toolkit errors and denied execution are handled separately.

Keep the declarations in the toolkit across chat restoration. Shell calls and outputs replay with their native event types. Effect 4.2.1 replays an ApplyPatch call as a `function_call` named `apply_patch` and its result as `apply_patch_call_output`. The streaming decoder assembles a JSON argument object from escaped diff fragments. Only the complete, matching operation can reach a handler. The low-level stream decoder without a toolkit rejects undeclared native application tools.

The [local tool comparison](../../../tests/effect/ai_local.mjs) sends 20 HTTP requests per SDK, checks 66 schema outcomes, covers all three patch operations and both shell tools after snapshot restore, and rejects an inconsistent final patch in DerpL. All handlers return fixture values. Run `node tests/effect/ai_local.mjs` for ASan or append `--miri`.

## Anthropic memory, text editor, computer use and Bash

`AnthropicTool.Memory20250818` and `AnthropicTool.TextEditor20250728(Some(400i64))` ask Claude to produce commands that the application executes. The SDK has no default filesystem handler. The application must enforce its own path, authorization and size policies before it performs an operation. Treat every path as untrusted input.

```derp
let tool = AnthropicTool.Memory20250818;
try tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always));
let usage = try agent.run_parts(inout chat, kit, options, stop, |call, inout out| {
    return tool.handle(call, inout out, |command| {
        if let FileCommand.View(path, range) = command {
            return read_allowed_memory(path, range);
        }
        return Err(AiError.ToolFailed);
    });
}, |event| Ok(()));
```

Here `read_allowed_memory` is an application callback returning `Result[StrBuf, AiError]`. The agent requests approval before execution. Restore the chat, supply a decision and call the same agent with the same toolkit to resume. The SDK encodes the returned string and correlates it with the original call ID. Use `tool.decode` for direct, scoped inspection. The path, text and optional line range are valid only during the callback.

Memory supports view, create, insert, replace, delete and rename. The editor supports view, create, insert and replace. The 20241022 and 20250124 versions accept `new_str` on insert and support undo. Versions 20250429 and 20250728 use `insert_text`. Both newer versions accept an optional character limit. Use `TextEditor20250429(None)` to omit the setting. The April adapter ignores a configured limit on the wire. The July adapter sends `max_characters` as an integer or null. A toolkit permits one editor version. All versions validate integer fields in the JavaScript safe integer range.

The same approval protocol supports computer-use tool calls. Declare the display in pixels and select a version. The SDK has no device access or built-in desktop handler. A call describes a proposed action. The application decides whether the action, its target, duration and coordinates are permitted.

```derp
let display = Display { width_px: 1200i64, height_px: 800i64, number: Some(2i64) };
let tool = AnthropicTool.ComputerUse20251124(display, true);
try tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always));
```

Use `tool.decode_action(input, |action| ...)` to inspect a borrowed `ComputerAction`. In an approved agent handler use `tool.handle_action(call, inout out, |action| ...)` and return an owned string. `ComputerUse20241022(display)` accepts key, type, screenshot, mouse move and left click. `ComputerUse20250124(display)` adds hold, wait, drag, scroll, mouse down and up, and double, triple, right and middle clicks. The 20251124 version adds a four-coordinate zoom region. Its second argument controls the outbound `enable_zoom` flag. The installed reference schema accepts incoming zoom actions independently of this flag. Durations must be finite. Display arguments, coordinate pairs, scroll amounts and region components must be safe integers. Validation does not enforce display bounds, key names, or nonnegative values.

`ModifierKey.parse` and `literal()` check and round-trip the standalone `alt`, `ctrl`, `meta` and `shift` vocabulary. They do not restrict the computer tool's free-form key strings.

`AnthropicTool.Bash20241022` and `Bash20250124` accept a string `command` and optional boolean `restart`. In a direct SDK call a missing value differs from explicit false, and null is invalid. Inspect a borrowed `BashRequest` with `tool.bash_request(doc, |request| ...)` or use `tool.handle_bash(call, inout out, |request| ...)` to return a string result from an approved application handler. This library supplies no command runner or sandbox. A schema-valid request carries no authority to run anything.

Use the SDK names `AnthropicMemory`, `AnthropicTextEditor`, `AnthropicBash` and `AnthropicComputerUse` in a tool choice and in handlers. `kit.names()` rejects collisions between application names and built-in wire names. The provider sends native declarations and version-specific beta headers. The stream decoder copies the native names for outstanding multi-client requests. Buffered responses, call-start events, calls and approval snapshots all use SDK names. History replays the wire names using the supplied toolkit.

### Configuration, calls and results

For a JSON declaration, pass the full ID and the factory argument object to `AnthropicTool.from_args`. It returns a tool and its handler failure mode. Supply an object even when no settings are needed. The mode defaults to `FailureMode.Error`. For example, the following binds the default schemas for later use with an application handler.

```derp
let (tool, mode) = try AnthropicTool.from_args("anthropic.computer_20251124", args, args.root());
try tool.register(inout kit, mode, Some(Approval::[JsonDoc].Always));
```

Computer settings use `displayWidthPx`, `displayHeightPx`, optional `displayNumber` and, on 20251124, optional `enableZoom`. The 20241022 ID includes `computer_use`. The two later IDs use `computer`. A native declaration always needs an application handler. The toolkit retains strict and deferred-loading hints on these tools, but Anthropic sends those fields only for user-defined tools.

For a direct SDK call, `tool.decode_parameters(doc)` returns a new owned JSON document. Dispose it after use. This codec selects the action or command, drops undeclared fields and checks exact array lengths. Approval predicates and bound JSON handlers receive this projection. The language model first tries Anthropic's structured-output representation. For example, `{"action":"left_click","coordinate":{"0":8,"1":12}}` becomes `{"action":"left_click","coordinate":[8,12]}`. A null optional coordinate, view range or restart flag becomes absent. If the structured conversion fails, the original JSON reaches ordinary toolkit validation. This lets array tuples pass and leaves malformed parameters subject to the selected failure mode. A replacement parameter contract keeps its own decoder.

For a native declaration without replacement codecs, `kit.validate_result(result, inout errors)` accepts a JSON string on success. A failure must be an AI error envelope or an `execution-denied` or `execution-interrupted` decision with a string reason. Native tools define no additional application failure schema. A bound typed handler supplies its own success and failure types. Use `failureMode: "return"` to report parameter or typed handler failures to the model. In the default error mode they leave through the error channel.

Run the [provider tool comparison](../../../tests/effect/ai_files.mjs) with `node tests/effect/ai_files.mjs`, or append `--miri`. Each SDK makes 49 loopback requests covering forced choice, approval and denial across snapshots, replayed results, split argument deltas and mixed dynamic and native declarations. The mixed request uses libcurl multi in native mode and the ordinary SSE client in Miri. The same test compares 136 action inputs, 19 declarations, 352 parameter and result projections and six dispatch outcomes. The handlers use fixture data only.
