# Structured output

## Provider schemas

`Options.strict_json` controls the strict flag on tool declarations and OpenAI structured output. It defaults to true for Responses and supported Claude models and false for Chat Completions. Strict OpenAI schemas require all properties, including nullable `Option` fields. Passing `Some(false)` preserves the derived required list on tool declarations. Structured responses for OpenAI and Claude declare all properties and encode optional values as nullable, independent of the flag. Local validation always applies to derived schemas. Google uses `parametersJsonSchema` and `responseJsonSchema` without a strict flag.

### Typed structured codecs

Use `StructuredCodec::[T].make(api)` to prepare a reusable JSON schema and its paired reader and writer. Use a schema-compatible wire type. Custom models can return scalar values, owned strings, arrays, nullable values, records or enums. HTTP providers can impose additional schema restrictions. The codec owns its buffers. A decoded value is independent of the codec. The same adaptation is applied to `generate_object` and the wire type of `generate_mapped`, according to the provider that actually answered the request.

```derp
@derive(std.codec.schema.Schema)
enum Choice { Idle, Pair(bool, bool) }

@derive(std.codec.schema.Schema)
struct Decision { pub reply: Choice, pub maybe: Option[bool] }

let codec = try StructuredCodec::[Decision].make(Protocol.OpenAI);
defer (move codec).dispose();
let schema = codec.json_schema();
let value = try codec.decode(input, inout errors);
let bytes = try codec.encode(value);
defer (move bytes).dispose();
```

OpenAI and Claude use `{"reply":{"Pair":{"0":true,"1":false}},"maybe":null}`. The decoder verifies required tuple keys and element types, including inside arrays and optional values. Extra provider properties are ignored. A null `@json(default)` property selects its application default. The codec keeps homogeneous arrays as arrays. Google keeps tuple arrays as well. OpenAI checks for an object root without a top-level union after transformation. A nonempty `@json(tuple)` record can therefore be the root. A union of unit variants becomes a string enum. Claude allows an enum root. This codec concerns structured responses, including the forced response tool on older Claude models. Ordinary tool argument decoding is separate.

The [structured output comparison](../../../tests/effect/ai_structure.mjs) compares the full provider schema and typed result through 15 loopback HTTP requests per SDK, including a custom compiler and a rejected short value. Run `node tests/effect/ai_structure.mjs` for ASan or append `--miri`.

### OpenAI and Claude runtime schemas

Use `OpenAiStructuredOutput.make(schema_json)` or `AnthropicStructuredOutput.make(schema_json)` when the schema comes from data. Pass an application JSON Schema with local `$defs`. The codec owns the source and provider schemas. Borrow the provider schema with `json_schema()`. Use `decode(provider_json, inout errors)` to recover application JSON and `encode(application_json, inout errors)` for the reverse direction. Both return independent owned buffers. Dispose the codec and each successful result.

- A string-keyed record with a schema in `additionalProperties` travels as an array of numeric-key pairs. A record can also declare fixed properties and a string index in `allOf`. Identical value schemas share one alternative. The decoder checks required keys and validates each entry. Duplicate keys retain the first position and final value.
- Record size limits count distinct keys. OpenAI receives `minProperties` as `minItems`. Neither provider receives a record maximum as `maxItems`, since several entries can decode to the same key. A local size failure identifies the record path and reports the violated `minProperties` or `maxProperties` bound.
- Use `prefixItems` for tuple positions and `minItems` for the required prefix. The provider receives numeric keys. Optional positions and optional object properties use null on the wire and are omitted when decoded. A schema in `items` describes the `__rest__` array. To describe fixed positions following the rest, set `x-effect-tail` to an array of their schemas. These become `__tail_0__`, `__tail_1__` and so on. Effect's JSON Schema export alone loses the types of this rest and suffix.
- Both converters expand local root references. Claude rejects reachable recursive definitions and allows scalar or union roots. OpenAI requires an object root and retains nested references for recursion. Claude checks reachable definitions with an explicit stack and skips completed subgraphs. The runtime decoder permits up to 128 nested calls. The JSON parser's depth limit also applies.
- Unions try complete alternatives in declaration order. The first successful branch supplies the value for `anyOf`. An original `oneOf` still requires exactly one match in both directions even though the provider sees `anyOf`. The runtime codec checks literals, numeric bounds, decimal `multipleOf`, array lengths and string lengths in UTF-16 code units. Both directions accept `0.3` as a multiple of `0.1` and reject `0.30000000000000004`. Supply the original string bound when importing a schema. For example, Effect exports `isMinLength(2)` as a minimum of one Unicode code point. A JSON document cannot recover the original check. Supply application checks in both directions with `with_codec`.
- Both providers retain compatible formats and describe unsupported ones. Claude preserves pattern conjunctions and omits unsupported numeric and array bounds. Numeric checks inside `allOf` inherit the enclosing numeric type when removing default descriptions. OpenAI merges compatible patterns and bounds.

### Source schemas and filter compilers

Use `OpenAiStructuredOutput.compile(source, filters, inout errors)` or `AnthropicStructuredOutput.compile(source, filters, inout errors)` for a schema that has executable checks. The codec owns the compiled schema, property paths and predicates. The source and dependency views only need to live through compilation.

`SchemaSource.Json` accepts a schema document. `Struct` takes required `SchemaProperty` entries. A `SchemaKey.Symbol` signature fails before JSON emission, even when its label is also a valid string key. `Undefined` encodes as null. `BigIntLiteral` takes canonical signed decimal digits and produces a string enum without a machine integer limit. `Suspend` invokes a writer when the schema is compiled. `Declaration` takes an expected name and a predicate. The provider sees a JSON value, and the predicate checks that value locally. To retain a named typed definition, pass the document from `Toolkit.json_schema::[T]()` for a wire type with `@schema(identifier = "PersonEncoded")`.

`compile` returns `AiError.UnsupportedSchema` for unsupported shapes. The supplied `ValidationErrors` distinguishes a non-string signature, an invalid OpenAI root, a circular root alias and a recursive Claude schema. The short `make(schema_json)` form discards these compilation details.

A `SchemaFilter` pairs an application predicate with a JSON Schema compiler. Omit `path` for the root or pass a sequence of string property keys present on both shapes. A generated tuple key is not an application property. The compiler receives the provider type and a JSON array containing the compiled dependency schemas in order. It writes one object. Structural fields such as `properties` and `required` cannot change the codec. A missing target or a non-object fragment fails compilation.

```derp
fn compile_prefix(kind: Slice[u8],deps: JsonDoc,inout out: StrBuf) -> Result[(),AiError] can(Alloc) {
    ensure(slice_eq(kind,"string"),AiError.UnsupportedSchema);
    out.append("{\"pattern\":\"^a\",\"minLength\":2}");
    return Ok(());
}

fn accepts(doc: JsonDoc,node: u32) -> bool can(Alloc) {
    let value = doc.str_slice(node);
    return value.len() >= 2usize && value[0usize] == 'a';
}

let path = [SchemaKey.String("value")];
let filters = [SchemaFilter { path,to_json_schema: compile_prefix,check: accepts,..default }];
let options = Options { object_filters: filters,buffered: true,..default };
let reply = try generate_object::[Answer](chat,options,stop,inout errors);
```

The HTTP encoder invokes each compiler once per projection after tuple and record conversion and before filtering provider keywords. A record compiler sees `array`. Its predicate sees the application object after decoding or before encoding. A rejected filter reports `Expected <filter>` at the application path, including when a provider omits a keyword such as `minLength`. Typed generation runs predicates on the validated wire JSON before the application mapping. An absent optional field skips its predicate.

### Retaining application checks

When a schema comes from a codec, retain its reader and writer. The provider schema can omit checks such as a custom format or a relationship between fields. The application callbacks receive the JSON shape before provider adaptation. The decoder returns an owned application value. The encoder borrows that value and returns owned JSON. The pair is reusable.

```derp
let provider = try OpenAiStructuredOutput.make(schema_json);
let codec = (move provider).with_codec::[Account](ApplicationCodec::[Account] {
    decode: read_account, encode: write_account,
});
defer (move codec).dispose();
let account = try codec.decode(reply, inout issues);
defer (move account).dispose();
let encoded = try codec.encode(account, inout issues);
defer (move encoded).dispose();
```

The same method works on `AnthropicStructuredOutput`. Both callbacks can allocate and return `SchemaErr`. Adding a validation issue rejects the result even when the callback returns success. Values must support JSON disposal, as for `generate_mapped`. A callback runs only after successful structural decoding or before structural encoding. Keep application-specific patterns, format checks and transformations in those callbacks. A standalone JSON Schema cannot supply executable checks. The [codec comparison](../../../tests/effect/ai_output_contracts.mjs) tests a transformed tuple with a pattern, custom format and an unexported refinement.

The [OpenAI comparison](../../../tests/effect/ai_openai_output.mjs) covers both OpenAI request formats. The [provider comparison](../../../tests/effect/ai_generation_edges.mjs) checks the schema, decoding, encoding and invalid values against the installed provider codecs.

### Custom model codecs

`PartModel.codec_transformer` accepts a `CodecTransformer`. Its callback receives the original JSON Schema and returns an owned `ObjectCodec` with a provider schema and an optional decoder. A factory preparing a request can call `ProviderOptions.object_codec()` and dispose the returned codec after encoding. Call `default_codec_transformer(input, filters)` directly or use `ProviderOptions.object_codec()` to compile the request’s `Options.object_filters`. Pass `[]` for a plain document. The default transformer expands local root references and keeps nonempty `$defs` for nested references. It rejects missing and circular root references.

For each structured answer the model resolves the configured codec after provider completion and tool handling, before the empty-output check. A rejected schema yields `AiError.UnsupportedSchema`. The decoder converts the original response text into owned JSON for the declared wire type. It runs only for present content. The original text stays available on the response. `Options.structured_failure` receives a borrowed failure context with that text and the validation errors on a failed projection. Copy anything needed beyond the callback.

An optional `Option[u32]` projection distinguishes a blank answer (`None`) from JSON `null` (`Some(None)`). The [model comparison](../../../tests/effect/ai_model_runtime.mjs) also checks split text, numeric strings, malformed JSON and schema rejection on blank output.

### Naming and empty results

Use `get_object_name::[Wire](options.object_name)` to read the effective name. Set `Options.object_name` to name the schema for OpenAI Responses or Chat Completions, or to choose the synthetic Claude tool name. With `None`, the SDK looks for `@schema(identifier = "Counter")` on the wire type and falls back to `generateObject`. Every explicit name takes precedence, including `Some("generateObject")`. A custom part model receives an explicit empty name unchanged. HTTP request encoders require a nonempty name. The same annotation can supply `description = "A count"` when the request omits a description. These declaration attributes apply to typed generation, including mapped and bound calls. A raw schema passed directly to the request encoder carries no declaration attributes. `Options.object_description` annotates the root schema. OpenAI Responses also uses it in `text.format.description`, which defaults to `Response with a JSON object`.

Use `generate_object_response` to inspect the typed value and the entire response, including tool calls, usage, response IDs and HTTP metadata. It accepts a toolkit for manual calls. Pass `true` for `allow_empty` when a tool request can legitimately come without a text answer.

```derp
var issues = ValidationErrors.new();
defer (move issues).dispose();
let options = Options { object_name: Some("Counter"), buffered: true, ..default };
let turn = try generate_object_response::[Counter](chat, kit, options, true, stop, inout issues);
defer (move turn).dispose();
try turn.response.append_to(inout chat);
if let Some(value) = turn.value {
    // Read the borrowed record here.
}
```

Generated records ignore undeclared JSON keys during projection. The original response text keeps those keys. Standalone `StructuredCodec.decode` uses strict validation. Consume a `GeneratedObject[T]` with `let turn = try (move reply).required();` to retain the response alongside a required `turn.result` of type `T`. Dispose the turn after use. An absent value returns `AiError.StructuredOutput(usage)`.

Only empty or whitespace-only text can produce `None`. Invalid nonempty JSON or a schema mismatch returns `AiError.StructuredOutput(usage)`. A completed response with a token limit still goes through projection. A complete JSON value can succeed, truncated JSON fails validation, and empty text is valid only with `allow_empty`. The response retains its finish reason. `generate_object::[T]` requires a value and returns it directly. Both paths retry the entire projection under the active execution plan and remove validation issues from failed attempts. Neither error records nor spans retain the raw model output.

Use `generate_mapped::[Wire, T]` when the provider needs a different representation from the application. The SDK derives the JSON Schema from `Wire`, validates each nonempty output against it, then transfers ownership of the decoded value to a scoped conversion. The conversion returns `Result[T, SchemaErr]`. It may apply stricter constraints and record path-specific issues. A new issue also rejects an otherwise successful conversion and releases its result. Returned values must support JSON value disposal.

```derp
let turn = try generate_mapped::[WireCounter, Counter](chat, kit, options, true, stop, inout issues,
    |own wire, inout errors| read_counter(move wire, inout errors));
defer (move turn).dispose();
```

The converter runs inside each execution-plan attempt. Keep side effects safe to repeat. The original response stays available on success. `Chat.generate_mapped` and `PersistedChat.generate_mapped` require a value, commit the original assistant text and roll back the added prompt on failure. The [codec comparison](../../../tests/effect/ai_codec.mjs) exercises a string-to-integer conversion, provider validation, local range checks, retries and restored history. Run `node tests/effect/ai_codec.mjs` or append `--miri`. This is a typed per-call equivalent of a codec transformer. It does not introspect and rewrite an arbitrary runtime schema.

### Structured responses with automatic tool execution

Use `generate_bound_object` for one model turn with registered handlers. The result owns the optional typed value, the original generation and the ordered tool results or approval requests. Dispose it once, even when the value is absent.

```derp
let turn = try chat.generate_bound_object::[Counter](Some("Count the items"), kit, options,
    true, stop, inout issues);
defer (move turn).dispose();
if let Some(value) = turn.value {
    // Use value while turn is alive.
}
```

The standalone function borrows a prepared chat. The methods on `Chat` and `PersistedChat` stage the new prompt and history. After recording an approval or denial, pass `None` as the prompt to resume. Use `generate_bound_mapped` to convert a validated wire value. One execution-plan attempt covers pending decisions, provider generation, handler resolution and conversion. A retry starts from the original history. It clears the failed attempt’s validation issues and retains any issues present before the call. After exhaustion, the final failure and its issues remain available. A persisted turn saves once after the plan ends. Handlers can run repeatedly, so make external writes idempotent or choose a single attempt.

The [tool comparison](../../../tests/effect/ai_object_tools.mjs) exercises 45 HTTP exchanges per SDK. It checks approval after reopening a session, denial, handler order, invalid conversions, token limits, Unicode whitespace and capability overrides. Run `node tests/effect/ai_object_tools.mjs` for ASan or append `--miri`.

### Claude response format

Claude 3 and the initial Claude Sonnet 4 and Opus 4 models use a single forced tool to return JSON. Its arguments become assistant text. Surrounding prose is discarded and response metadata remains available for replay. The adapter only advertises this tool, even when a toolkit is bound. The tool has no local handler. Newer models receive `output_config.format` with the schema and can request regular tools. Keep their names distinct from the object name.

For model aliases, set `anthropic_structured_outputs` in `Options` or `ModelConfig`. Use `Some(true)` for the native format or `Some(false)` for the forced tool. This setting also selects the strict tool flag and corresponding beta header. Inline system message support is independent.

The [validation comparison](../../../tests/effect/ai_validation.mjs) runs 35 loopback exchanges per SDK using the installed Effect 4.2.1 OpenAI and Anthropic clients, including the legacy Claude fallback. Run `node tests/effect/ai_validation.mjs` for ASan or append `--miri`.
