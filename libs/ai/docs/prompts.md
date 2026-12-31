# Prompts and conversation history

## Exchanging prompts with Effect

Use the portable prompt codec to exchange conversation input with Effect 4.2.1. The input is the JSON string returned by Effect `chat.exportJson`. The output is suitable for Effect `Chat.fromJson`.

```derp
let prompt = try Prompt.from_json(input, byte_limit);
defer (move prompt).dispose();
let updated = try prompt.set_system("Check the attached documents.");
defer (move updated).dispose();
var chat = try updated.to_chat();
defer (move chat).dispose();
try chat.user("Summarize the result.");
let history = try chat.prompt();
defer (move history).dispose();
let encoded = try history.export_json();
defer (move encoded).dispose();
```

Use `Prompt.from_response_parts(encoded, max_bytes)` for a JSON array encoded with Effect `Response.AllParts()`. The limit checks the input before parsing. This operation folds one response into a continuation. It does not execute tools. Append the resulting prompt to the original input before constructing a live chat.

```derp
let turn = try Prompt.from_response_parts(parts_json, byte_limit);
defer (move turn).dispose();
let continued = try prompt.joined(RawInput.History(turn.view()));
defer (move continued).dispose();
let chat = try continued.to_chat();
defer (move chat).dispose();
```

For a borrowed array of `DecodedPart` values use `Prompt.from_decoded_parts(doc, parts)`. It serializes the batch and applies the same fold. For a transformed tool result, set `ResponseResult.encoded_result` to the document node intended for history. Ordinary response encoding reads `result`. The fold uses `result` when the override is absent. A node containing JSON null is an explicit override. To send a batch directly, `ResponseSchema.Stream.encode_parts(doc, parts)` returns owned JSON and rejects complete text and reasoning. Use `Part` for collected output and `All` for mixed batches.

Text and reasoning with the same ID occupy independent streams. Their positions follow start order. Provider metadata objects merge one level deep per provider. Scalars, arrays and null replace the earlier value. Only nonempty partial text survives an interruption. Reasoning needs a closing event for replay. A single plain text part is exported as a string. Unmatched deltas and ends are ignored, as in Effect.

Completed provider results stay in the assistant message. A local result for a call absent from this response precedes the assistant message. Results for calls in the response follow it, even when the result appeared first on the wire. Approvals remain pending after `to_chat()`. The fold checks every part before dropping preliminary results, argument fragments, citations, finishes, errors and response metadata. For continuation with pending approvals, authenticate the entire response and its prior history.

For a parsed `JsonDoc`, use `Prompt.validate_node(doc, node)`, `PromptMessage.validate_node(doc, node)` or `PromptPart.validate_node(doc, node)` before importing a complete prompt, one message or one part. The message check returns its `PromptRole` and enforces the parts allowed for that role. These checks cover encoded data. Effect adds JavaScript brands when it decodes that data.

### Reading prompt messages

Use `PromptMessage.decode(doc, node)` to read one message. For system input use `system_text(doc)`. For other roles, `for_parts(doc, visitor)` exposes typed `PromptBody` values, including one text part for a scalar string. `PromptPart.decode(doc, node, Some(role))` checks a standalone part against its containing role. Pass `None` to accept any part kind. Keep the same document alive for all visits and calls to `encode(doc)`.

`Prompt.from_messages(doc, array)` imports a parsed array without opening a chat. Like `Prompt.from_json`, it supplies omitted defaults, strips undeclared fields and keeps provider options. A single unconfigured text part encodes as a string. `Prompt.make(RawInput.History(prompt.view()))` makes an independent copy that preserves message identities for incremental requests.

Use `input.normalized::[T](visit)` to borrow an existing history directly or normalize text and typed messages for one scoped visit. Use `Prompt.make(input)` for an independent owner. For an existing history, the copy retains its logical identity and message identities. Compare two whole histories with `a.view().same(b.view())`. Appending to one copy gives it a new identity and leaves the other owner unchanged. A suffix view does not identify a whole history.

Create `var errors = PromptIssues.new();` and use `Prompt.from_iterable(inout errors, next)` when the messages come from a generator. Dispose the diagnostics after use. Each successful pull transfers one `JsonDoc` containing a message. Return `Ok(None)` at end of input. The importer releases each document before the next pull. An unknown role reports the message index, such as `$[3]`. A recognized role reports the marker, options and content independently, including errors inside parts even when the header is invalid. File data diagnostics include nested `href` or `base64` fields and the rejected native alternatives. A recognized part in the correct role reports individual fields, including nested paths such as `$[3].content[1].modelOutput[0].text`. Unknown or misplaced variants keep the part index. Any schema failure discards the entire history. A source error takes precedence and removes diagnostics added during that call.

Read `errors.leaves` for standard validation paths. `errors.groups()` gives the nested `Composite` and `AnyOf` failures in postorder. A group at position `i` contains all groups in `[first_group, i)` and all leaves in `[first_leaf, end_leaf)`. A union without a matching variant is itself a leaf. Paths retain field names and array offsets. This representation omits JavaScript AST and transformation wrappers.

### Constructing portable messages

Use `prompt.add_parts` to append a typed portable message. This path accepts arbitrary JSON arguments and results, including provider-executed results in assistant content. It checks the role, options and parts before appending. Conversion to a live chat applies the additional provider and execution rules.

```derp
let call = PromptCall { id: "c1", name: "search", params: args_node, ..default };
let parts = [
    DecodedPromptPart { body: PromptBody.Call(call), options: Some(provider_options) },
    DecodedPromptPart { body: PromptBody.Approval("a1", "c1"), ..default },
];
try prompt.add_parts(doc, PromptRole.Assistant, parts[..], None);
let next = try prompt.joined(RawInput.Text("Continue"));
defer (move next).dispose();
```

All node indices must belong to `doc`. The prompt copies the message and retains no borrow. Supply a single text part without part options for a system instruction. A user or assistant message with one unconfigured text part encodes as a scalar. Other content keeps its array boundaries. `joined` preserves both inputs and the identities of existing messages.

`Content.Bytes` preserves nonempty binary data even when the file is labeled `text/plain`. An explicit `Content.Document` with that media type requires UTF-8. Claude decodes plain text byte arrays and base64 data URLs (including tagged URLs and optional charset parameters) to UTF-8. An ordinary string stays literal even if it looks like base64. Malformed base64 and invalid UTF-8 fail before dispatch. DerpL rejects invalid UTF-8 where a replacement-mode text decoder would insert replacement characters. Image and PDF strings retain their base64 payloads without the data URL prefix.

Use `PromptFileData.Raw(bytes)` to encode arbitrary bytes as a tagged byte array. `Bytes(file)` holds a checked, encoded file from the decoder. `String` keeps a string literal and `Url` writes a tagged URL. Use `PromptModelOutput.decode(doc, array)` to supply a text and file override, including an empty one. Its `for_parts` method lends each part with its options.

`Prompt.has_marker`, `DecodedMessage.has_marker` and `DecodedPromptPart.has_marker` test for an Effect marker key on a JSON object. Even a null or forged value counts as present. Decode the input to check its shape. On decoded messages and parts, `provider(doc, key)` distinguishes absent options from an explicit JSON null.

Run the [portable codec comparison](../../../tests/effect/ai_prompt_schema.mjs) with `node tests/effect/ai_prompt_schema.mjs --miri`.

### Reading a single response part

`ResponseSchema.Part` accepts complete text and reasoning. `ResponseSchema.Stream` accepts their start, delta and end events, incremental parameters and error events. Both accept tool calls and results, approval requests, sources, files, response metadata and finish records. Use `ResponseSchema.All` for the union.

```derp
let part = try ResponseSchema.Stream.decode(doc, node);
if let ResponseBody.TextDelta(id, delta) = part.body {
    try append_fragment(id, delta);
}
let wire = try part.encode(doc);
defer (move wire).dispose();
```

The borrowed part and its node indices belong to `doc`. Pass that document back to `encode`. The output is independent of it. Use `ResponseFile.bytes()` to materialize an owned binary buffer. Decoding validates the file without allocating that buffer. For registered tools, `decode_with(kit, mode, doc, node, inout errors, visit)` checks results and lends the part to a callback. Choose `ToolParameters.Validate` for schema checks, `Declared` for opaque parameters under a known name, or `Deferred` to resolve the name later. `Encoded` accepts a JSON value for a known local tool and checks the wire parameters of a provider tool that executes without a local handler. Results use the registered schema in every mode.

Use `part.provider(doc, key)` to read provider metadata. An absent key returns `None`. A JSON null has its own node. `DecodedPart.has_marker` checks only for the decoded marker. Validate incoming JSON with `decode`.

### Direct binary frames

Use `part.encode_file_binary(doc, limit)` and `PromptPart.decode_file_binary(bytes, limit)` for Effect 4.2.1 `Prompt.FilePart` frames. They preserve string data, bytes and URLs. For responses, `schema.encode_binary(doc, part, limit)` and `schema.decode_binary(bytes, limit)` support complete text and reasoning, their start, delta and end events, and generic tool results with optional text or file model output. The schema must admit the part. Other response variants return `AiError.Unsupported`. Named tool schemas with custom binary payloads are outside this format.

Both encoders return owned buffers. Both decoders return validated, owned JSON documents. Keep the document alive while borrowing a part from its root. The limit covers the frame body including the mode byte and excludes its length prefix. Encoding may allocate intermediate JSON before checking the final frame size. Decoding requires one complete frame with fields in canonical order.

### Projecting a named tool call or result

`ToolPayload::[A,R,F].decode` validates the name and selects parameters, success or failure. Use `part.encode_tool(name, doc, payload)` for the inverse operation. For different wire and application types, use a [tool codec](tools.md).

```derp
let projection = try reader.decode_part::[Input,Score,Rejected](part, "rank", doc, inout errors);
defer (move projection).dispose();
let encoded = try writer.encode_part::[Input,Score,Rejected](part, "rank", doc, projection.value, inout errors);
defer (move encoded).dispose();
```

`projection.encoded` owns the fields selected by the wire schema. `projection.value` owns the transformed value. Both survive the source document. Keep the document while using the borrowed part to re-encode its header. The writer may use a different service from the reader. A mismatched name or result branch fails before encoding. If the part contains an explicit `encoded_result`, the writer validates it against the selected wire schema. `encode_part` reports a mismatch under `$.encodedResult`. The output still comes from the application value and the writer’s service.

For multiple tool names, declare an enum with one `ToolPayload` per tool. Each variant name matches its wire name exactly. `decode_tools` rejects unknown names, then checks the corresponding parameter, success or failure schema. `encode_tools` checks the name and branch against the part again.

```derp
enum Operations {
    lookup(ToolPayload[Lookup,StrBuf,bool]),
    flag(ToolPayload[bool,u32,StrBuf]),
}

let value = try part.decode_tools::[Operations](doc, inout errors);
defer json_dispose_value::[Operations](move value);
let wire = try part.encode_tools::[Operations](doc, value);
defer (move wire).dispose();
```

Use a named `ToolCodec` for tool names that cannot be enum variants. For a [typed catalog](tools.md#keeping-tool-types-through-a-merge), give each tool a `ToolPart[A,R,F]` variant. The compiler checks the complete set of names and domain types. Variant order is independent of declaration order.

```derp
enum Parts {
    raw(ToolPart[JsonDoc,bool,bool]),
    hosted(ToolPart[Add,bool,bool]),
    scale(ToolPart[u32,u32,u32]),
}

let value = try catalog.decode::[Parts,Bias](part,doc,Bias { bias: 3u32 },inout errors);
defer (move value).dispose();
let wire = try catalog.encode(part,doc,Bias { bias: 5u32 },value);
defer (move wire).dispose();
```

`ToolPart.Call` owns the decoded parameters. `ToolPart.ResultPart` owns a `ResolvedToolResult` with success, application failure, AI error, denial or interruption. The [example](../tests/tool_catalog.derp) implements `Parts.dispose` by moving the active payload into its own `dispose` method. Keep the original part and document for the response header. Reading and writing may use different schema services. Neither operation needs the handler dependencies.

### Provider results before JSON

Use `contract.with_encoded_result(result, provider, json)` to inspect a result before writing the response. A provider-defined tool without a handler lends its typed `ResolvedToolResult` to `provider`. Other contracts lend checked JSON bytes to `json`. The declaration selects the callback independently of the part’s `provider_executed` flag. The caller retains the original result.

For example, declare `@json(optional) pub cursor: Option[StrBuf]` on a provider result record. The provider callback can inspect the declared field even when its value is `None`. At the JSON boundary, `ToolRecord.encode` omits this field and `ToolRecord.decode` rejects an explicit null. A handler’s JSON encoding keeps `"cursor":null`. Both paths retain a present string.

This rule applies to annotated top-level properties of typed provider success and failure records. Ordinary nullable fields and raw JSON retain their existing representation. A fixed record has no dynamic key membership. After transport, a missing cursor decodes to `None` and cannot reveal whether JavaScript originally had an own property set to `undefined`. See the [native test](../tests/response_upstream.derp) and [Effect comparison](../../../tests/effect/ai_response_provider.mjs).

### Response timestamps

Use an ISO timestamp with an explicit zone for interchange. For example, `2024-02-29T23:59:59.1-01:30` encodes as `2024-03-01T01:29:59.100Z`. The output always includes milliseconds and a UTC suffix. The decoder accepts partial ISO dates, signed six-digit years, minute or second precision and offsets in either `±hh:mm` or `±hhmm` form. It normalizes days up to 31 and accepts `24:00` at the end of a day. The resulting instant must be within 100 million days of the Unix epoch, inclusive.

Effect 4.2.1 passes these strings to JavaScript `Date`. The DerpL decoder follows the [Node 26.13.0 date parser](https://github.com/nodejs/node/blob/v26.13.0/deps/v8/src/date/dateparser-inl.h) and its [date, clock and zone rules](https://github.com/nodejs/node/blob/v26.13.0/deps/v8/src/date/dateparser.cc). A `T` after a valid ISO date requires a strict clock and zone syntax. Legacy HTTP, mail and numeric dates allow English month prefixes, weekday names, AM/PM, US timezone abbreviations, nested comments, interleaved date and clock fields and irregular separators. For example, `2001!02@03 GMT+24` encodes as `2001-02-02T00:00:00.000Z`. The same offset is invalid in `2001-02-03T04:05+24:00`.

An omitted zone normally means UTC. Effect checks for a zone and a date-only shape before JavaScript parses the fields. An input such as `0001-13-01` can therefore reach the legacy parser as a local calendar date. A NUL byte or an unfinished parenthesized comment can also hide the supplied UTC suffix. In these cases the decoder reads the host offset with `std.linux.time.local_time`. A repeated hour uses the earlier instant and a skipped hour moves forward by the gap. Local results depend on the process timezone and installed timezone data. JavaScript engines and Node builds can differ on legacy input, including extremely large offsets.

The [focused comparison](../../../tests/effect/ai_output_contracts.mjs) exercises metadata decoding, validation, canonical encoding, prompt replay and the shared `QuotaExhaustedError.resetAt` conversion.

### URL fields

Tagged files, response sources and decision images use the same absolute URL parser. Decoding validates the URL and borrows the input. Encoding writes the serialized form. For example, `HTTPS://BÜCHER.Example:443/a/../b c` becomes `https://xn--bcher-kva.example/b%20c`. Special network hosts use percent decoding, Unicode mapping, NFC, contextual joiner and bidirectional checks, Punycode and numeric IPv4 parsing. Non-special opaque hosts preserve case. File URLs retain the drive root when a path climbs above it, including after removing dot segments. Source visitors receive the serialized URL for the duration of the callback. Live user attachments normalize their URL before the provider scheme check.

Validation requires `Alloc` for normalization. Allocation failures propagate separately from rejected input. The [tables](../../url_idna/tables.derp) use Unicode 17 data under the [Unicode license](../../url_idna/UNICODE-LICENSE.txt). Regenerate them from the repository root with `python3 tests/effect/fixtures/url_tables.py` and ICU 78. Applications use the generated DerpL module directly.

`ResponsePart.validate_node(doc, node)` checks one encoded response part independently of stream order. Use `kit.validate_part(doc, node, inout errors)` to check call arguments and bound result schemas too. Neither operation runs a handler. These checks use the same timestamp and URL transforms as the standalone codec.

`Prompt.empty()` starts an ordered collection. Add text with `text(PromptRole.User, value)` or append another prompt with `concat(other)`. Both mutate the receiver. `for_messages` visits a role and the borrowed JSON of each message. System combinators return a new owner. `set_system` replaces all system messages. As in Effect, `prepend_system` and `append_system` add a leading message combining the supplied text with the first system message and keep the original messages.

Build fresh input with `Prompt.make(RawInput.Text("..."))` or `RawInput.Messages`. Use `prompt.message` to append one typed message atomically. The constructor copies the borrowed input, including an optional message-level JSON object in `options`. System input accepts one text part. Use user content for files and text, assistant parts for reasoning, calls and approval requests, and a tool message for decisions and local results. Preliminary tool results never enter the prompt.

```derp
let parts = [
    PromptPart.Content(Content.Text("Summarize this document.")),
    PromptPart.Content(Content.Bytes("application/pdf", "draft.pdf", pdf)),
];
let messages = [PromptMessage { role: PromptRole.User, parts: parts[..], ..default }];
let prompt = try Prompt.make(RawInput.Messages(messages[..]));
defer (move prompt).dispose();
```

The portable codec validates roles and part types after applying the byte limit. Native chat import checks approvals across the complete history. Authenticate histories and approvals before resuming execution.

### Provider settings

`PromptMessage.options` applies to the message. Set `part_options` to a slice of UTF-8 JSON objects, one for each part. Leave the slice empty to use only the options inferred from the typed payload. A system instruction has message options only.

```derp
let settings = [Utf8.checked("{\"openai\":{\"imageDetail\":\"high\"}}") ?? return Err(AiError.InvalidRequest)];
let media = [PromptPart.Content(Content.Bytes("image/png","image.png",bytes))];
try prompt.message(PromptMessage {
    role: PromptRole.User, parts: media[..], part_options: settings[..], ..default
});
```

The live chat keeps message and part options, including unknown provider keys, in a separate buffer. Empty user, assistant and tool messages and adjacent tool messages keep their boundaries. Native snapshots preserve these fields. Truncation keeps leading system instructions and releases discarded options. Providers read the settings they support. Google rejects later system messages. Anthropic places them according to the active model and prompt.

Local results can supply `modelOutput` on success or failure. An empty override hides the encoded result from ordinary function output. The original value remains in history. OpenAI application tools have their own result contracts. An imported portable prompt has no usage counters. Imported assistant messages infer a stop or tool finish. Live conversion may normalize file and text representations. Remote assistant files still require portable forwarding.

Use `PromptPart.Hosted` with complete provider events, or call `chat.prompt()` after a generation. Portable hosted pairs use `providerExecuted: true` and remain in the assistant message. They never enter a local toolkit. Import into live chat checks the ID, provider, name, completion and failure status of each pair. An unanswered hosted call imports with `Finish.Unknown`. Portable history carries no usage or finish reason, so use a native snapshot to preserve a provider pause. OpenAI full history needs the matching result for each supported hosted call.

| Portable names | Replay |
| --- | --- |
| `OpenAiWebSearch`, `OpenAiWebSearchPreview`, `OpenAiFileSearch`, `OpenAiCodeInterpreter`, `OpenAiImageGeneration` | Select `Options.openai_history: Some(OpenAiHistory.Full)` for inline hosted items. Imported pairs do not grant permission to reference stored items. For full replay, the call’s `options.openai.itemId` takes precedence over the result’s item ID, followed by the portable tool ID. Stored references use the result’s item ID when present. |
| `OpenAiMcp` | [Remote approvals](hosted-tools.md#openai-remote-mcp) retain the proposal in `options.openai.mcpRequest`. A decision can be sent without the original proposal. Only `FullWithMcp` can replay the proposal itself, and it requires that data. Result `itemId` can differ from the tool call ID. |
| `AnthropicWebSearch`, `AnthropicWebFetch`, `AnthropicToolSearchBM25`, `AnthropicToolSearchRegex`, `AnthropicCodeExecution` | Rebuild server-use and result blocks for Claude. Tool search results carry the reference list. Code parameters distinguish programmatic, shell and editor calls. |
| Claude MCP tools | Supply `options.anthropic.mcp_tool.server` on both parts. The tool name stays unchanged. A result must match the call ID, name and server in the same assistant turn. |
| `GoogleCodeExecution` | Rebuild native `executableCode` and `codeExecutionResult` blocks with their thought signatures. A program failure or timeout stays in the typed outcome of a successful tool result. |

Claude uses `options.anthropic.caller` for direct and programmatic calls. The portable `toolId` maps to the native `tool_id` for `code_execution_20250825`. An approval request or decision retains its provider options during a portable round trip. Claude skips the approval records when constructing Messages input. OpenAI skips a tool result tagged `execution-denied` when `options.openai.approvalId` identifies the decision that covered it.

Unknown hosted tools require native handling. Effect 4.2.1 can omit the parameters of some parameterless OpenAI calls in memory and then reject its own chat export. DerpL writes an empty object for those parameters.

The [typed prompt comparison](../../../tests/effect/ai_portable.mjs) imports five histories into Effect, compares twelve hosted pairs and seven HTTP requests per SDK and checks rejection of malformed pairs. It normalizes the plain user text wrappers on OpenAI. Run `node tests/effect/ai_portable.mjs` for ASan or append `--miri`.

### Tokenizing a portable prompt

Bind a `PromptTokenizer` to tokenize entire messages with their original roles, multipart content and provider options. Implement `encode(self, prompt: PromptView, inout ids: Vec[u32]) -> Result[(), AiError] can(Alloc, Block, Ffi)`. The SDK passes an empty ID vector to each call. Append the token IDs in order. `prompt.len()` counts messages and `prompt.for_messages` borrows each role and its full serialized JSON. The included byte encoder emits one ID per byte of each serialized message, including options and punctuation.

```derp
with PromptTokenizer = ByteTokenizer {};
let ids = try prompt.tokenize();
defer (move ids).dispose();
let recent = try prompt.truncate(8192usize);
defer (move recent).dispose();
```

For an owned encoder use `PromptEncoder::[S].make(move state, encode)` and bind the result with `with PromptTokenizer = encoder;`. The callback borrows the state and a `PromptView`, appends `u32` IDs to the supplied vector and returns a fallible unit result. Dispose the encoder when finished. `RawInput.tokenize()` and `RawInput.truncate(budget)` normalize text or typed messages once. `RawInput.History` and direct `PromptView` calls borrow the existing message bytes. A failing callback discards partial IDs and stops suffix selection.

`Prompt.truncate` leaves its input unchanged. It starts with the last message, adds one preceding message per step and tokenizes each whole candidate so token merges across boundaries count correctly. It stops at the first over-budget candidate. Each candidate borrows the original storage. Only the result copies message bytes. Errors propagate even when an earlier candidate fit. An empty prompt needs no encoder calls.

This matches Effect's message-suffix policy. It can drop system instructions or leave a tool result without a call. Check the retained messages before converting them to a live chat. Use `Chat.truncate` with the per-record `Tokenizer` counter when complete user turns and the system prefix must stay together.

The [interchange comparison](../../../tests/effect/ai_prompt.mjs) exports a real Effect chat, composes its messages in DerpL and reimports all five resulting histories into Effect. It compares 15 tokenization results and four truncated prompts against Effect, including a tokenizer that merges a tool reply with its preceding assistant message. Both SDKs send the original chat and the retained suffix through OpenAI and Anthropic over loopback. Run `node tests/effect/ai_prompt.mjs` for ASan or append `--miri`.

### System messages and prompt caching on Claude

`provider.supports_system_messages_in_history(options)` reports the concrete provider's capabilities. For a model returned by `language_model`, call `Provider.model_supports_system_messages_in_history(model, options)` inside the scope to include active model and configuration overrides. For Claude, the model defaults match the installed Effect 4.2.1 adapter, including its optimistic default for unknown model IDs. Use `Options.mid_conversation_system_messages` to override detection for one request. The override does not change the provider or subsequent requests.

Leading instructions use the top-level `system` field. On capable models the encoder holds later instructions until the next assistant group or the end, following a user or tool-result group. If even one instruction cannot be placed, all instructions move to the top in order. Unsupported Claude models also use that form. The last text of an assistant prefill is trimmed.

For prompt caching, pass `{"anthropic":{"cacheControl":{"type":"ephemeral","ttl":"1h"}}}` in `PromptMessage.options` or on a part in portable prompt JSON. Omit `ttl` for the provider default, or select `5m` or `1h`. Explicit part settings take priority. A message setting uses the final eligible block, skipping thinking and redacted thinking in assistant turns. Tool result content and its outer result may have separate settings. Native snapshots preserve applied breakpoints. Export to portable JSON can move a message setting to its target part. Other providers omit Claude cache settings. The adapter checks the option shape. The provider enforces the number and order of breakpoints, model availability and cache lifetime.

The [Claude history comparison](../../../tests/effect/ai_system.mjs) compares 16 full request bodies and collected answers on loopback with the 4.2.1 adapter. It checks grouping, fallback, model defaults, overrides, tool outputs, hosted search, image and text breakpoints, signed and redacted thinking, absent reasoning and usage. Run `node tests/effect/ai_system.mjs` for ASan or append `--miri`.

## OpenAI Responses settings

Imported system instructions use the developer role for reasoning models. The adapter checks the base name after removing a leading `ft:`. GPT-3, GPT-4, ChatGPT, chat-latest and numbered GPT chat variants use the system role. Set `openai_reasoning_model` to override inference. `openai_include` accepts a slice of `OpenAiInclude` values. Explicit entries come first. Top log probabilities, encrypted reasoning and tool outputs add missing entries once. `openai_top_logprobs` requests log probabilities even at zero.

Choose the history mode to match the provider's state.

- `OpenAiHistory.References` with `openai_store` enabled treats imported item IDs as available on the current provider account. Only select it for trusted history from that account. The default does not infer that permission from portable IDs. An unfinished hosted call needs an explicit `options.openai.itemId` to emit a reference. A paired result supplies the reference for the pair. A web search call and a separate search result carrying distinct explicit item IDs produce two references in prompt order.
- `openai_conversation` sends the provider conversation ID and skips items already represented by provider IDs. Local tool outputs remain visible. It cannot be combined with incremental response IDs.
- `OpenAiHistory.Full` reconstructs inline items. Summaries with the same ID in one assistant message share a single item at their first position. Empty summaries contribute no text. Later encrypted content replaces earlier content.

## Tracking a portable prompt

Use one `ResponseIdTracker.new()` per provider session. Bind it with `with ResponseTracking = inout tracker;` for [portable model operations](generation.md#portable-prompts-on-a-part-model). Collected replies use the first metadata part. Streams record each metadata ID as it arrives. For explicit tracking after receiving a response, call `tracker.mark_parts(prompt, first, end, response_id)` for the half-open range sent. Append the assistant turn and new inputs, then call `tracker.prepare(prompt, visit)`. The callback borrows the previous response ID and a `PromptView` of the suffix. Dispose the tracker when the session ends. To share it across threads, protect each operation with a `Mutex[ResponseIdTracker]`. The [concurrent tracker test](../tests/response_id_tracker.derp) marks and clears one tracker from separate threads before preparing a fresh turn.

For a prompt with resolved local decisions, tracking uses the provider copy after approval requests and responses are removed. User and system messages keep their identities. Rebuilt assistant and tool messages receive fresh identities, so later requests can miss the previous prefix even when their JSON matches.

Every message before the last assistant must be marked. The last of those marks determines the ID. The assistant itself needs no mark. Missing prefixes, missing assistants and empty suffixes clear all marks. Concatenation preserves message identity. Reimporting the same bytes creates distinct messages. For automatic tracking on custom providers, see [PartModel](providers.md#local-inference-and-custom-transports).

## Incremental OpenAI Responses

For a conversation on one OpenAI Responses endpoint, opt into sending the new suffix and the previous response ID. Use storage only when server-side retention is acceptable.

```derp
let options = Options {
    openai_history: Some(OpenAiHistory.Incremental),
    openai_store: true, ..default
};
let first = try chat.generate_text("First question", kit, options, stop);
(move first).dispose();
let second = try chat.generate_text("Follow-up", kit, options, stop);
defer (move second).dispose();
```

A completed HTTP generation or streamed response ID records the originating provider and chat internally. On the next request, the provider sends `previous_response_id` and only the user or tool messages after that assistant turn. The separate `Chat.new(system)` instruction is resent on every call. An agent's second round can consist entirely of the new function output. This works for the blocking `LanguageModel` path and its execution plans. Manual `encode_request` and `start_multi` do not reuse previous response IDs.

The marker travels only with an unchanged chat prefix. A new provider instance, changed billing scope, `provider.clear_response_ids()`, snapshot restoration, discarded history, or a generation appended to another chat prevents reuse. After an in-band error, malformed event or visitor interruption, a response ID already received can still be reused. A turn containing metadata alone updates the ID and keeps the suffix after the last assistant. Other persisted item references remain controlled by the storage setting. A standalone `ResponseBuilder` cannot mark an arbitrary message as provider-confirmed. Reuse does not implicitly enable storage. An endpoint without access to the prior response can reject the ID.

When an incremental HTTP request fails with a provider invalid-request error, the SDK makes one full-history request on the same provider. A typed rejection after metadata alone can still fall back. The default [SSE error parts](failures.md) count as content and never initiate fallback. The SDK stops this internal replay after the first content event or any visitor error. The retry preserves the deadline, cancellation token, billing scope, tools and storage flag. It occurs within the current execution-plan attempt. Normal plan policy still applies if the full request fails.

`Some(OpenAiHistory.Full)` requests inline history directly. This is also the internal fallback mode. It suppresses item references, joins the stored call and result for each supported hosted tool, and resends function calls, reasoning and assistant text with their IDs. An unpaired hosted call or result yields `AiError.UnmatchedTool`. Its description includes the SDK name and call ID when they are safe printable identifiers of at most 64 and 128 bytes respectively. Inline MCP calls and proposals yield `AiError.Unreplayable`. Both failures map to `InvalidRequestError`. The explicit [FullWithMcp mode](hosted-tools.md#openai-remote-mcp) is never selected by automatic fallback. Use this mode only when the full prompt, including previously generated files, may be transmitted to the endpoint.

Run `node tests/effect/ai_incremental.mjs` for ASan or append `--miri`. The [loopback test](../../../tests/effect/ai_incremental.mjs) compares 15 requests per SDK, including buffered and streamed HTTP 400 recovery, all four supported hosted tools, one agent tool round, a second rejection and a 401. On a regular full-history request, assistant references and inline assistant text are compared by content. Recovery checks the complete reconstructed items. Ten further requests per SDK compare error parts, failed finishes, continued output, malformed events, cancellation, chat history and rejected MCP fallback. Eight additional DerpL requests exercise typed in-stream rejection, interruption, cancellation, provider isolation and truncation. Snapshot identity is checked on a text chat because Effect rejected the hosted fixture during `Chat.exportJson` with a missing `params` field.
