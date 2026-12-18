# Hosted tools and provider output

Select provider tools separately from `allowed_tools`, which filters local handlers. Availability and charges depend on the provider and model. This example enables OpenAI search and a code container.

```derp
let domains = [HostedId { value: "example.org" }];
let stores = [HostedId { value: "vs_1" }, HostedId { value: "vs_2" }];
let options = Options {
    hosted: Some(HostedTools {
        web_search: Some(WebSearch {
            domains: Some(domains[..]), context: Some(SearchContext.Low), ..default
        }),
        code_execution: Some(CodeExecution { memory: Some(ContainerMemory.GB4), ..default }),
        file_search: Some(FileSearch { stores: stores[..], max_results: Some(4u32), ..default }),
        ..default
    }),
    ..default
};
```

| Provider | Hosted settings | Events and continuation |
| --- | --- | --- |
| OpenAI Responses | `WebSearch`, `CodeExecution`, `FileSearch`, `ImageGeneration`, `McpServer` | Each completed tool has a call and a result. Stored item references require explicit opt-in. |
| Anthropic | `WebSearch`, `WebFetch`, `ToolSearch`, `CodeExecution` | SDK names for hosted events and paired results. Complete wire envelopes replay in the corresponding assistant message. |
| Google | Default `WebSearch`, `GoogleRetrieval`, `url_context` and `CodeExecution` | Grounding metadata, URL context, executable code and matching results. This adapter does not mix these tools with local function declarations or force tool choice. |
| Chat Completions | Unsupported | Local function calls only. |

For OpenAI, `WebSearch.location` accepts an approximate country, region, city and timezone. Set `preview: true` for the preview tool. Only stable search accepts an allowlist of domains. Code execution accepts either an existing container ID or an automatic container with up to 50 file IDs, a memory limit and an optional network policy. File search accepts a nonempty array of vector stores, 1 to 50 matches, a score threshold from 0 to 1, a ranker and hybrid embedding and text weights. Supply `filters` as JSON with comparison nodes or nested `and` and `or` groups. The SDK validates the filter shape up to 32 levels before sending a request. Other providers reject OpenAI-specific settings.

Use `CodeExecution.network_policy` only with automatic OpenAI containers. Set it to `Some(ContainerNetwork.Disabled)` to disable outbound access, or use a nonempty allowlist.

```derp
let domains = [HostedId { value: "example.org" }];
let code = CodeExecution {
    network_policy: Some(ContainerNetwork.Allowlist(domains[..], None)), ..default
};
```

The optional second argument is a nonempty slice of `DomainSecret` records. Each needs a domain, name and value. The request body contains these values, so keep it private. Limits apply to the decoded strings. A value may contain up to 10,485,760 Unicode code points.

## Checking SDK values

`OpenAiTool` covers the three [application tools](application-tools.md) plus `CodeInterpreter`, `FileSearch`, `ImageGeneration`, `Mcp`, `WebSearch` and `WebSearchPreview`. Only the application tools return true from `requires_handler()`. Configure hosted tools in `HostedTools`. Registering them for local dispatch returns `AiError.ToolConfiguration`.

`GoogleTool` covers `GoogleSearch`, `GoogleSearchRetrieval`, `UrlContext` and `CodeExecution`. Both enums expose `id()`, `name()` and `provider_name()`. Check a JSON node with `accepts_args(doc, node)` for the SDK configuration, `accepts(doc, node)` for parameters and `accepts_result(doc, node)` for success. For OpenAI, `accepts_failure(doc, node)` checks the tool-specific failure schema. These predicates leave the document intact. An SDK void schema accepts any input. The Responses adapter emits `{}` for parameterless calls. Google 0.16 uses Effect 3, where an empty configuration struct accepts any non-null input and the default call parameters must be an empty object.

The typed request encoder separately checks the limits above. Responses decoding checks interpreter log and image records, file matches and their attributes, and search, open-page and find-in-page actions. URL sources need a URL and API sources need a name. Search status is required. Code and image status default to `completed`. Missing interpreter outputs and file matches become JSON null before checking the result. The SDK schemas require those keys even when their value is null.

## Native Anthropic declarations

Use `AnthropicDeclaration.User` for a named object schema or `AnthropicDeclaration.Provider` for one of the sixteen built-in versions. `AnthropicProviderTool.Local` wraps an application tool and reports `requires_handler()` as true. Web search, fetch, code execution and tool search run on the provider. For high-level generation register application handlers on the toolkit and put remote tools in `Options.hosted`.

```derp
let options = AnthropicToolOptions { cache: PromptCache.Hour, defer_loading: Some(true), ..default };
let declaration = AnthropicDeclaration.Provider(
    AnthropicProviderTool.CodeExecution(ClaudeCodeVersion.August2025), options);
let json = try declaration.encode();
defer (move json).dispose();
```

For a native Messages request, call `declaration.write(inout out)` inside a JSON writer's tools array. Discard the writer on failure. Encoding a declaration only writes JSON. It registers no handler. Common options cover allowed callers, cache control, strict mode and deferred loading. Custom and local declarations also accept an array of input objects as JSON. Custom tools can request eager input streaming. Fetch can restrict URL sources independently for user input, local results and server results. See the [declaration tests](../tests/provider_settings.derp) for all versions and filters.

## Anthropic hosted tools

For Anthropic, choose positive per-tool limits independently from the local response count limit. A web tool may have an allowlist (`domains`) or a blocklist (`blocked_domains`). Domain lists must be nonempty. Search accepts an approximate location. Fetch accepts a citation flag and content token bound. The SDK emits the beta headers required by these tool versions.

```derp
let domains = [HostedId { value: "example.org" }];
let options = Options {
    hosted: Some(HostedTools {
        web_search: Some(WebSearch { domains: Some(domains[..]), max_uses: Some(2u32), ..default }),
        web_fetch: Some(WebFetch { citations: Some(true), max_content_tokens: Some(512u32), ..default }),
        tool_search: [ToolSearch.Regex, ToolSearch.BM25],
        code_execution: Some(CodeExecution { anthropic: Some(ClaudeCodeVersion.August2025), ..default }),
        ..default
    }),
    ..default
};
```

`ToolSearch.Regex` selects pattern lookup. Pass an empty slice to disable search, one mode, or both modes in declaration order. Duplicate modes fail with `AiError.ToolConfiguration`. Mark candidate tools with `Toolkit.configure` and `defer_loading`. Server-side programs, shell commands and editor operations emit `AnthropicCodeExecution` and never invoke local handlers.

Use `accepts_parameters(doc, node)` and `accepts_result(doc, node, failed)` on `WebSearch`, `WebFetch`, a `ToolSearch` mode or a `ClaudeCodeVersion` to check SDK values. The web tools also expose `accepts_args(doc, node)` for Effect’s camelCase configuration. The request limits above apply when encoding.

Both execution versions accept tagged program, shell and editor inputs. August 2025 (the default) also accepts untagged programs. May accepts plain and encrypted program results and program errors. August adds shell and editor results and errors. A nonzero return code is a completed program result.

`try part.anthropic_value()` returns owned JSON with call discriminants and unwrapped tool references. Dispose the buffer after use. `part.json` holds the replay block. Decoding and history import check the operation, error code, required nullable fields, output file types and references. Snapshots omit request settings and accept the union of both versions. A pause, incomplete turn or `tool_use` stop may leave calls unanswered. An `end_turn` with a missing hosted result is invalid.

Streaming shell and editor calls emit a complete tagged JSON value in `ToolArgumentsDelta` when their input block closes. Replay preserves the original provider input and result block. Only local tool results become user messages.

Run [the Claude comparison](../../../tests/effect/ai_claude.mjs) with `node tests/effect/ai_claude.mjs --miri`. It checks Effect 4.2.1 schemas, malformed histories and eight buffered or streamed loopback exchanges per SDK, including replay.

For streamed arguments, `Event.ToolCallStart(index, id, name, provider_executed)` opens the call. Join `ToolArgumentsDelta(id, fragment)` by call ID until `ToolArgumentsEnd(id)`. Calls can interleave. Use the complete `Event.ToolCall` or `Event.Hosted` for dispatch or display, since buffered responses and terminal snapshots can omit fragments. OpenAI local functions carry both `Call.id` (the call ID for the handler and its output) and `Call.item_id` (the provider item ID). An OpenAI patch diff can finish its argument preview without a registered tool. Dispatch still requires a complete call and a registered tool. The decoder checks output indices and item IDs, verifies completed arguments against streamed bytes and suppresses repeated terminal items. A cancelled visitor aborts the stream before the next event.

## Google hosted tools

With Google, choose `web_search: Some(WebSearch { ..default })` for standard grounding or `google_retrieval: Some(GoogleRetrieval { mode: Some(GoogleRetrievalMode.Dynamic), threshold: Some(0.75f64) })` for legacy dynamic retrieval. A threshold must be finite and in the range from zero to one. The installed Google 0.16 adapter restricts code execution and URL context to model names containing `gemini-2`. DerpL applies the same model check. Set `url_context: true` to request URL context. Read the resulting `urlContextMetadata` from the Google finish metadata.

Use `part.google_value(visitor)` to read a borrowed `GoogleExecution.Code(language, source)` or `GoogleExecution.Output(outcome, output)`. The result can omit output. No tool code runs locally. `GoogleOutcome` distinguishes success, failure, a deadline and an unspecified outcome.

Google 0.16 and DerpL allow a response to finish with unanswered code calls. Each call gets a distinct ID within the turn. Only the latest call can receive a result, and it can receive one at most once. If two calls precede a result, both calls remain in history and the result belongs to the second. Chat import rejects orphan results, mismatched IDs and unknown outcome or language labels.

Native snapshots preserve the provider's finish reason even when calls remain unanswered. Portable prompts carry no finish reason, so importing a turn with any unanswered call gives it `Finish.Unknown`.

The [Google tool comparison](../../../tests/effect/ai_google_tools.mjs) makes 12 local HTTP exchanges per SDK. It compares all four native tools, unanswered and adjacent calls, paired results and orphan or repeated results in buffered and streaming responses with Google 0.16 on Effect 3. It combines DerpL's REST tool array into the single object used by that adapter. It checks generated ID pairing, decodes the wire parts with Effect 4.2.1 and compares the restored interrupted call with `Prompt.fromResponseParts`. It separately verifies native replay from both portable and stored histories including signatures.

## Hosted events

`Event.Hosted` contains a borrowed `HostedPart`. A call and its result share an ID and never invoke a local handler. A standalone OpenAI file search or preview search completion emits only a result when the stream omitted the opening item. Stable web search emits the call when its action is known. Each completed search counts once in `Summary.hosted_calls`, including a standalone result. OpenAI uses wire names such as `code_interpreter_call`. Both versions of web search use `web_search_call`. The `preview` flag distinguishes the preview variant, even without an action. Its call JSON holds the container and code, a search action or an empty object for a parameterless tool. Search and code result JSON holds the status and any outputs, matches or search action. A status other than `completed` sets `failed` and retains partial data. Anthropic and Google retain the provider blocks. `Summary.hosted_calls` counts provider activity separately from local `calls`. Grounding alone does not count. `Options.max_hosted_calls` bounds decoded calls per response (default 128). It does not set a billing limit at the provider. Token counts exclude monetary cost.

## OpenAI remote MCP

Set `HostedTools.mcp` to one `McpServer`. Supply a nonempty label. The SDK allows both the server URL and connector ID to be absent. A usable endpoint may require one of them. The Responses endpoint receives the optional `authorization` value in the request body. Keep that body private. Server settings stay out of chat snapshots.

```derp
let names = [HostedId { value: "read" }];
let server = McpServer {
    server_label: "docs", server_url: Some("https://docs.example.org/mcp"),
    allowed_tools: Some(McpAllowed.Filter(McpFilter {
        tool_names: Some(names[..]), read_only: Some(true)
    })), ..default
};
let options = Options { hosted: Some(HostedTools { mcp: Some(server), ..default }), ..default };
```

`McpAllowed.Names(names[..])` sends just the allowlist. `require_approval` accepts `McpApproval.Always`, `Never` or `Rules(always, never)` with two optional filters. An omitted setting leaves approval policy to the provider.

A proposal emits a hosted call and `Event.ToolApprovalRequest`. Use `chat.for_approvals` to inspect the parsed arguments and `request.mcp_request`, which contains the wire item with the remote tool name. Verify the server and action before calling `chat.respond(ApprovalResponse { approval_id: id, approved: true, ..default })`. Each decision uses the provider approval ID, falling back to the proposal item ID. The generated call ID is separate.

After all remote decisions, the next Responses request sends each decision once, in submission order, without the reason. Stored replay adds an item reference before each reply. Local approvals still need agent dispatch. MCP items never run local handlers.

The `OpenAiTool.Mcp` SDK result schema requires string arguments, name and server label. A failure also requires a string error. The Responses wire envelope is more permissive and preserves the original fields. A completed `mcp_call` emits a hosted call and result. The result retains its provider `item_id`, original arguments, name, optional server label and non-null output or error. An error sets `failed`. A linked completion reuses the generated call ID, even in the same stream. Discovery lists are ignored.

The [loopback comparison](../../../tests/effect/ai_provider_tools.mjs) checks six exchanges per SDK. Like Effect 4.2.1, `OpenAiHistory.Full` and automatic full-history fallback reject inline MCP calls and proposals with `AiError.Unreplayable` before sending the request. MCP approval responses are valid input items. For compatible servers that also accept MCP output items as inputs, `OpenAiHistory.FullWithMcp` reconstructs each call from its paired result or retained proposal. The comparison checks those items against the original wire data.

## OpenAI image generation

For OpenAI image generation, request previews explicitly. The response and event byte limits include base64 data, repeated snapshots and framing. Choose them for the expected output size.

```derp
let images = ImageGeneration {
    model: Some("gpt-image-1"), size: Some("1024x1536"),
    quality: Some(ImageQuality.High), output_format: Some(ImageFormat.Webp),
    output_compression: Some(84u32), partial_images: Some(2u32), ..default
};
let options = Options {
    hosted: Some(HostedTools { image_generation: Some(images), ..default }),
    max_event_bytes: 8388608usize, max_response_bytes: 33554432usize, ..default
};
```

The optional `input_image_mask` accepts `ImageMask.FileId(id)` or `ImageMask.ImageUrl(data_url)`. Input fidelity, moderation and background are configurable. The SDK rejects empty values, compression above 100, more than three previews and transparent JPEG. Model-specific size and quality constraints are checked by the provider.

Match `Event.Hosted(part)` with name `image_generation_call` and kind `HostedKind.Result`. The `partial_image_index` is a zero-based sequence per item. These preliminary results have `provider_executed() == false` and never enter a snapshot or increment the completed call count. For final results the index is absent. Success has `{"result":...}`, failure also has `status`, and the payload may be null. `part.decode_image(inout bytes, max_bytes)` validates base64 on demand and appends the decoded bytes. It returns `Ok(false)` for a null result and leaves the buffer unchanged on error. Use a fresh or cleared buffer for each complete image. The SDK does not inspect the decoded image format.

OpenAI requests default to `store: false`. With `Options.openai_store: true`, the provider can retain the response. Enable this only when retention is acceptable, and reuse the same provider account and project. With the default history mode a subsequent OpenAI request references each stored assistant message with a provider ID, reasoning item, function call or completed hosted pair exactly once if both requests opted in. Otherwise the SDK sends local calls inline and keeps hosted activity in local history. A fallback to another protocol omits the OpenAI item IDs. Text without a stored provider ID stays inline. Portable prompts carry the reasoning ID and encrypted content but do not grant permission to reference stored items. The SDK does not fetch missing stored items.

`Event.Source` contains a citation or grounding JSON object. Google inline output emits `Event.ResponseFile` with a MIME type, base64 payload and thought signature.

## Documents and citations

`Content.Document` supports both user attachments and tool output. Use `DocumentData.Bytes` for raw PDF or UTF-8 text and `DocumentData.Url` for a remote document. These parts enable Anthropic citations by default. Set `citations: false` for an attachment that should stay out of the citation index.

```derp
let input = [Content.Text("Summarize the note and cite its sources"),
    Content.Document(Document {
        media_type: "text/plain", file_name: "note.txt",
        data: DocumentData.Bytes(note), title: "Meeting notes",
        context: "Reviewed draft", ..default
    })];
try chat.user_parts(input[..]);
let answer = try generate_text(chat, kit, options, stop);
defer (move answer).dispose();
try answer.for_sources(chat, |source| {
    match source.source_type {
        SourceType.Url(url) => show_link(source.title, url),
        SourceType.Document(media, filename) => show_document(source.title, media, filename),
    }
    return Ok(());
});
try answer.append_to(inout chat);
```

Anthropic receives the title (falling back to the file name), context, citation flag and document beta header. Inline plain text is sent as text. The other protocols use their ordinary file support and omit the Anthropic options. Existing `Content.Bytes` and `Content.Url` send attachments without opting into citations.

Each `Source` has a title, a `SourceType`, a one-based ID scoped to the response and typed `Citation` metadata. The strings are borrowed for one callback. The ID is a deterministic ordinal, so include the response identity when using it as a key across replies. It differs from the opaque IDs created by Effect. URL values are strings and the SDK never follows them.

| Carrier | Typed metadata |
| --- | --- |
| OpenAI Responses | `OpenAIUrl` text range, `OpenAIFile` and `OpenAIPath` file ID and index, `OpenAIContainer` file and container IDs |
| Anthropic | `AnthropicChars` and `AnthropicPages` quoted text and provider range, `AnthropicWeb` quoted text and encrypted index |
| Google | `GoogleWeb` for each distinct web URL with a title, in first occurrence order |

For live output, construct one `SourceReader.new()` per response, call `reader.push(chat, event, visit)` with each streamed event and dispose the reader. A repeated Google URL is suppressed within that reader. Pass the original prompt to both the reader and `answer.for_sources`. They use it to resolve Anthropic document indices, including citable tool result files. Web search hits include `Citation.AnthropicSearch` with the optional page age. Web Fetch adds citable documents after the attachments in the prompt. The source reader keeps each fetched title or URL and media type for the current response. If the provider omits a title, the URL is used. A fetched document has an empty filename. After committing an answer, use `chat.for_sources(response_index, visit)`. The snapshot retains the resolved file identity so dropping earlier turns does not change it. Unresolved Anthropic document indices and unsupported citation kinds produce no typed source. Malformed required fields of a recognized source return `AiError.InvalidResponse`.

`Event.Source(protocol, item_id, json)` and `ResponsePart.Source(protocol, item_id, json)` preserve the provider payload. `item_id` is the OpenAI Responses text item ID when supplied, or empty. Completed Responses text messages with an ID and annotations replay the annotation array in the corresponding assistant message. Matching is local to a single turn, including when blocks are interleaved or IDs recur later. The raw source records stay out of fallback requests and the local token count. Other source metadata remains available to the application. The source reader does not resolve Google grounding support spans. Arbitrary provider options and citation objects from other SDKs are outside the snapshot format.
