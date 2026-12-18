# Endpoint contracts

## Typed HTTP resources

```derp
@derive(std.codec.schema.Schema)
linear struct Lookup { pub id: u32, pub query: StrBuf, pub limit: Option[u32] }

@derive(std.codec.schema.Schema)
struct Sum { pub n: u64 }

@derive(std.codec.schema.Schema)
enum Refusal { Zero, Limit(u32) }

fn lookup() -> Endpoint[Lookup, Sum, Refusal] {
    return Endpoint::[Lookup, Sum, Refusal].new(HttpMethod.Get, "/users/:id");
}
```

With ID 7, query text `a+b` and no limit, the client sends `GET /users/7?query=a%2Bb`. The client encodes each path value separately. On the server an encoded slash stays in the capture. The query decoder interprets `+` as a space.

Use `parent.import_groups(child)` to reuse an API definition. The child keeps its
own paths and annotations when the parent prefixes a route or overrides a
default. Only declared groups are imported. A group with a captured service
context has a single release owner. Transfer it with `parent.merge(move child)`
instead. See the [group isolation tests](../tests/upstream_endpoint.derp).

### Path templates and prefixes

A capture can occupy a whole segment or share it with static text and other captures. For example, `/item-:id([0-9]{2})-:rev(\\d+).json` in a DerpL string matches `/item-42-3.json`. Its OpenAPI path ends in `/item-{id}-{rev}.json`. A generated link substitutes the encoded values and omits the constraints. The server checks the constraints against the decoded segment before invoking the handler. See the [mounted comparison](../tests/path_patterns.derp).

- A matching field declares a scalar parameter. JSON renames apply. Once the input declares parameters, a missing segment-leading name like `/:tenant` is invalid. An undeclared embedded colon like `/pre:fixed` is literal. If no fields match, the router retains raw captures and URL builders leave the template intact. Use `@http(params = true)` on the request type to require declared captures even on empty records or when no encoded field matches.
- On GET, HEAD, OPTIONS and TRACE, `@http(params = true)` places unannotated fields in the closed path record. Mark query fields explicitly with `@http(query = "q")`. For `/x/:a$b`, declaring only the optional key `a$b` leaves the path literal. A supplied value stays out of the query and the handler receives `None`. Declaring `a` instead binds the value before the literal suffix `$b`. See the [mounted requests](../tests/upstream_builder.derp).
- A terminal `:name?` binds an `Option[T]`. For `/items/:id?`, a missing ID selects `/items` and `Some(8u32)` selects `/items/8`. Both variants dispatch to the same handler. Required captures take a plain scalar. The client rejects empty values and dot segments. Repeated capture names are invalid.
- Prefixing removes one trailing slash from the prefix. A root endpoint takes the resulting prefix. Prefixing `/` by `/` produces an empty path in the descriptor and selects the root on the wire. Prefixing `*` by `/assets/` produces `/assets/*`. The wildcard also serves the bare prefix unless another route handles it.
- Static prefixes match without ASCII case distinctions. The router normalizes repeated and trailing slashes, preserves capture case and checks a maximum of 100 UTF-16 code units per named value. Wildcard tails have no parameter length limit. A static match takes priority over a parameter, a constrained parameter over a plain one and a plain parameter over a wildcard. Use `::` for a literal colon in the router.
- Constraints use the shared [ECMAScript matcher](../../../std/alloc/ecma_pattern.derp) over UTF-16 code units without the Unicode flag. Lookarounds, counted repetitions and backreferences follow the same capture numbering as the reference router. Each parameter consumes the next numbered capture, so use noncapturing groups such as `(?:7|9)` inside a constraint to keep later parameters aligned. Expressions nest up to 128 levels. A segment stops matching after 262,144 instructions, including nested assertions. Isolated surrogates in capture text become U+FFFD.

### Open records and unions of path parameters

Put `@http(params = true)` on one **field** to bind the complete set of
router captures. Other fields retain their query, header or body bindings.

```derp
@derive(std.codec.schema.Schema)
linear struct Lookup {
    @http(params = true, key_prefix = "x") pub keys: JsonRecord[StrBuf],
    @http(query = "q") pub search: Option[StrBuf],
}

@derive(std.codec.schema.Schema)
linear struct ByName { pub name: StrBuf }
@derive(std.codec.schema.Schema)
linear struct ById { pub id: u32 }
@derive(std.codec.schema.Schema)
enum Key { Name(ByName), Id(ById) }
@derive(std.codec.schema.Schema)
linear struct Fetch { @http(params = true) pub key: Key }
```

- Import `JsonRecord` from `std.codec.json`. Its values use a single required HTTP scalar codec. Omit `key_prefix` to accept every key. The prefix is a literal, case-sensitive string. For `Lookup`, `/users/:xId` captures `xId`. The route `/users/:id` also mounts, but the handler receives an empty record. Strict params parsing rejects the extra key.
- An enum needs at least two variants, each carrying one record of scalar fields. The decoder tries records in declaration order against the same captures, applying JSON renames and the params parse policy. For `Fetch`, `/users/:id` with `/users/7` selects `Key.Id`. If every variant fails, the server reports a params error before invoking the handler. With codecs disabled, all values must have string wire codecs.
- A typed client supplies the record or selected enum variant. JSON clients pass a flat object such as `{"params":{"id":7}}`. The URL builder substitutes every named placeholder after filtering or branch selection. Missing required keys fail with `SchemaErr.Invalid`. Extra keys never enter the query. A prefix can add captures without changing the declaration.
- Keep a single source for the params slot. Combining a grouped field with a closed request type, another params field or a separate matching scalar is invalid. Body alternatives and URL projections must preserve the params type and key prefix.
- `request_field_at` exposes one field for this slot. Its `params` holds `PathSchema.Record(prefix, valueCodec)` or `PathSchema.Union(enumCodec, branchAt)`. Pass a zero-based index to `branchAt` to obtain the branch record codec. OpenAPI renders the path placeholders and omits the dynamic keys from the parameter list.

See the [server and client comparison](../tests/path_schemas.derp).

### Request declarations

For a method read at runtime, parse its uppercase token with `HttpMethod.parse`.
`Endpoint::[I,O,X].make(method,path,disable_codecs)` validates the whole buffered contract.
To inspect a declaration before mounting it, call
`validate_endpoint(descriptor,id,inout message)` with a `StrBuf`. It clears
the buffer and returns `Ok(())` for a valid descriptor. On
`SchemaErr.Invalid` it reports missing path keys by wire name, conflicting
payload encodings, incompatible streams or ambiguous response headers.
Other invalid declarations can return a general diagnostic.
It returns `SchemaErr.Invalid` before exposing a malformed route. Use
`with_prefix::[D,R](descriptor,prefix,use)` for a temporary derived endpoint
of type D. This works for buffered, multipart, stream, mixed and upgrade
descriptors. The callback borrows the composed path after validation.
The original keeps its path. Every branch retains its parse options, codec
mode and media order. For a closed record, a prefix that introduces a missing segment-leading parameter fails before the callback runs.

Use `http_server.HttpMethod` for both route registration and typed requests. HEAD accepts buffered successes and failures. The server runs the encoder and sends status and headers without body bytes. Streaming HEAD successes and upgrades are invalid. The router uses a `u16` mask for the nine methods in an Allow header.

| Method | Captures | Remaining input |
| --- | --- | --- |
| GET, HEAD, OPTIONS, TRACE | Scalars with an optional final capture | Query fields, with absent options omitted |
| POST, PUT, PATCH, DELETE, QUERY | Scalars with an optional final capture | JSON object excluding captured fields |
| POST, PUT, PATCH, DELETE, QUERY without bound captures | None | Complete JSON input, including enums |

Use `@http(header = "X-Client")` on a field of any of the three records to move it to a header. Use `@http(query = "rev")` on an input field to choose a query key even for POST. Each field has one source. Headers are case insensitive. Duplicate declarations, duplicate scalar values, reserved framing headers and attempts to supply a projected field inside the JSON body fail validation. Omit an optional field by passing `None`.

A declared `Content-Type` header overrides the generated media type for a buffered request or response and for a streaming response. The encoder emits the header once. Multipart requests supply their own boundary, and streaming uploads choose their media through the stream descriptor.

Set `endpoint.disable_codecs = true` to declare explicit wire properties.
Path captures and request headers require strings. Query and form properties
can also be sequences of strings. Use `StrBuf` for values like `007` that
must retain leading zeros. A `WithHeaders` response can declare an integer
header. In this mode OpenAPI keeps its declared integer bounds. The HTTP
writer formats the value in decimal. JSON bodies and domain mappings stay active.

A buffered JSON request can use a scalar directly. To map a domain value to
a JSON string, mark its type `@json(string)` and implement
`from_json_string(raw: Slice[u8]) -> Result[T,JsonErr]` and
`to_json_string(self) -> Result[StrBuf,JsonWriteError]`. Both may allocate.
The JSON writer quotes the returned text and releases its buffer. See the
[date and finite number codecs](../tests/contract_values.derp).

Use `@openapi(opaque = true)` on a string declaration to leave its JSON
schema unconstrained. An explicit HTTP string codec describes a string
parameter when enabled and preserves the opaque declaration when disabled.
Use `@openapi(key_annotations = "...")` for JSON metadata on a field use.
It appears in `allOf` separately from the value schema. A checked type can
set `@schema(check = true, json_schema = true)` and implement
`to_json_schema(inout doc: JsonDoc, node: u32) -> Result[(),SchemaErr]` to
add its constraints when OpenAPI or OpenRPC builds that type's schema.

For a domain record that occupies one HTTP string, mark its type
`@http(string = true)` and derive its JSON schema. Implement
`pub fn from_http(raw: Slice[u8]) -> Result[T,SchemaErr]` and
`pub fn to_http(self) -> Result[StrBuf,SchemaErr]`. Both may allocate.
The decoder receives a decoded property value. The encoder transfers the
string to the binding, which applies escaping and header validation.
For example, the [ticket codec](../tests/http_properties.derp) maps
`Ticket { n: 1u32 }` to `v1`. Its path, repeated query, header and form
properties use the same conversion. OpenAPI describes the wire string.
JSON bodies keep their JSON schema. A failed conversion rolls back the
request target and headers appended by `encode_request`.

Use `http_request::[D,I,Item]()` and `http_client_request::[D,I,Item]()`
to check an input branch at compile time. For a buffered branch, `I` includes
the body and `Item` is `()`. For an upload, use the binding record and its
element type. Incremental multipart takes `FormPart` on the server and
`MultipartBody` on the client. A mixed contract checks each pair together.

Use `client_input(descriptor,index)` on a buffered endpoint or an
`HttpRoute` borrowed inside `api.access`. An absent branch returns `None`.
A valid branch with no body has `payload == None`. Inspect the properties
of each slot with `field_at(slot,index)`. The request is `optional()` only
when there are no property groups or body. A group whose fields are all
optional still counts. `form_data()` selects a multipart branch.
The operation, request view, cancellation and call settings stay separate.

For one SSE call, select
`method.sse_options(SseOptions { max_event_size: Some(4096usize), ..default })`.
The returned method keeps the original descriptor's settings for omitted
fields. Set `dispatch_empty_named_events: Some(true)` to deliver named
events with empty data. On a mixed reply these settings apply only to
the SSE branch. The original method retains its defaults. For independent
decoding, apply the options to a local descriptor with
`options.apply(inout descriptor)` before calling `decode_response`.
See the [split event comparison](../tests/scoped_groups.derp).

The same setting applies to mixed uploads. In the [score example](../tests/http_context.derp),
both the NDJSON upload and the JSON replacement keep `007` in the path.
The upload still runs the item encoder on each send, and the server applies
the selected payload decoder. The generated operation describes both media types.

Path, header and query scalars may be owned UTF-8 strings, integers, floats or booleans. A scalar query key may occur once. Use `Vec[u32]`, `LinearVec[StrBuf]` or a fixed array for repeated query and form fields. For example, `tags=blue&tags=red` binds two strings in order. A singleton still produces an array. A fixed array requires exactly its declared length. Empty arrays emit no pairs, so a receiver requiring that key will reject the request. Unrelated query parameters are ignored. Path fields cannot be overridden through the request body. The assembled record goes through schema validation before dispatch.

With automatic codecs, query and form fields may also contain records. Each level adds a bracketed name. A field named `filter` with a nested record `range` and an integer `start` produces `filter%5Brange%5D%5Bstart%5D=5`. Arrays of scalars repeat the full leaf key. Nested fields use their JSON names, including `@json(rename = "...")`. Inside a record, use nonempty names without brackets. An optional record with no encoded leaves is absent on receipt. Strict query parsing checks the complete decoded path. Supplying the same scalar twice fails validation. See [the round trip](../tests/annotations.derp) for a renamed field, an optional record and a repeated boolean key.

Use a `MappedQuery[T,Wire]` field to map one domain value to a declared
query shape. Implement `to_query(self) -> Result[Wire,SchemaErr]` and
`from_query(own wire: Wire) -> Result[T,SchemaErr]` on `T`. The client
borrows `value` to encode the link. The server validates `Wire` before
passing ownership to `from_query`. The handler reads the result through
the field's `value`. OpenAPI describes `Wire`. For example, the
[flags codec](../tests/openapi_options.derp) maps a bit mask to two
booleans and encodes 2 as `flags=true&flags=false`.

Map the entire sequence for a repeated field. For a sequence of records,
`@http(json_string = true)` on the item preserves each object as JSON.
An ordinary record array uses Effect's lossy `[object Object]` spelling
and fails to decode.

- `endpoint.call(pool, client, input, stop, inout cause)` borrows the input. Supply a `Client` with an [absolute HTTP or HTTPS base](routing.md#client-urls), for example `http://127.0.0.1:8080`. Keep the shared `HttpPool` alive for all calls. `endpoint.encode_request(input, inout url, inout headers)` appends the request target and CRLF-terminated header fields, then returns an owned body, which is empty for GET, HEAD, OPTIONS and TRACE.
- Use `endpoint.matches(req)` for a small dispatcher or `endpoint.bind(inout router, id)` with `http_server.Router` for a method-aware trie. The application maps each matched ID to its handler. Pass the original request view to `endpoint.serve(req, inout writer, handler)`. The handler borrows `I` and transfers ownership of `O` or `X`.
- The default statuses are 200 for `O`, 500 for `X` and 400 for invalid input. Annotate the response record with `@http(status = 201)` or the failure record with `@http(status = 409)` to change the corresponding status. For a named status, use `@http(status_literal = "Created")` or `@http(status_literal = "Conflict")`. The literal is case sensitive. Specifying both forms or an unknown literal fails at compile time. Use `@http(empty = true)` to omit the body entirely. For example, `@http(empty = true, status = 202)` can carry an acknowledgement ID in a response header. Every field of an empty record must have another source. Statuses 204 and 205 require an empty response. The client decodes a typed application error as `CallError.Remote`. Other statuses, transport failures, schema errors and invalid routes have separate cases. The client owns decoded successes and remote errors, including any strings or collections they contain.
- Use `(move error).dispose()` to release a `CallError` that still owns its remote payload.

To derive a response status from nested validation checks, mark the
record `@http(checks = true)` and implement
`pub fn http_checks[R](use: inout scoped fn(HttpCheck[Self]) -> R) -> R`
with the record name in place of `Self`. Build the tree with
`HttpCheck.filter` and `HttpCheck.group`. Use `checks.accepts(self)` in
`schema_check` to run the predicates in declaration order. A group
annotation wins over its children. Otherwise the last annotated check
wins. `annotate(None)` clears the status to the channel default, including
when a record itself declares a status. See
[the nested check tests](../tests/upstream_client.derp).

For an invalid declared error response, pass the issues from
`decode_reply_with_issues` to `error.response_cause(issues)`. The first
reason records the status. The second describes unsupported media or
a schema failure. A mapped domain record can supply
`@http(check_message = "...")` for its failed refinement.

### One standard error

Import the error from `http_api` and use it directly as the third type
argument. A handler for the first route can return `Err(NotFound {})`.
The client receives `CallError.Remote(NotFound {})`.

```derp
let lookup = Endpoint::[Lookup, Sum, NotFound].new(HttpMethod.Get, "/users/:id");
let quiet = lookup.set_error::[NotFoundNoContent]();
```

Both routes return 404 on failure. The first sends
`{"_tag":"NotFound"}` as JSON. For the second, return
`Err(NotFoundNoContent.default())`. It sends no body or content type.
The client reconstructs a `NotFound` in the wrapper's `value` field.
Use the empty form when a typed HEAD client must decode an error from status alone. OpenAPI includes the tagged schema only
for the JSON form.

| Status | Error | Status | Error |
| --- | --- | --- | --- |
| 400 | BadRequest | 409 | Conflict |
| 401 | Unauthorized | 410 | Gone |
| 403 | Forbidden | 422 | UnprocessableEntity |
| 404 | NotFound | 500 | InternalServerError |
| 405 | MethodNotAllowed | 501 | NotImplemented |
| 406 | NotAcceptable | 503 | ServiceUnavailable |
| 408 | RequestTimeout | | |

Each error also has a `NoContent` form. Call `encode()` to obtain an owned
`StrBuf` and dispose it after use. `NotFound.decode(bytes)` requires the
matching tag and ignores extra keys. Set `endpoint.parse.error` to
`Some(ParseOptions.strict())` to reject extra keys on the client.
`NotFoundNoContent.decode(bytes)` discards any valid JSON value or accepts
empty input. The endpoint JSON codec accepts only an empty body or JSON
`null` for that form.

Calling `respond(inout w)` directly on either form sends the status with
an empty body. Both expose `name()`, `status()` and `ignored()`.
See the [standalone error test](../tests/standard_errors.derp) for all 26
forms, including a route that accepts both representations.

### Several response statuses

Use an enum on either channel when one endpoint returns multiple statuses or representations.

```derp
@http(responses = true)
enum Publication { Available(Book), Created, Accepted, NoContent }

@http(status = 429, problem = "urn:budget", title = "Slow down")
@reporter(ignored = true)
@derive(Problem)
linear struct Budget {
    pub detail: Option[StrBuf],
    pub instance: Option[StrBuf],
    pub bucket: StrBuf,
}

@http(responses = true)
enum Denied { BadRequest, NotFoundNoContent, Throttled(Budget) }
```

`Book` is the application's 200 response record. Created, Accepted and NoContent select empty 201, 202 and 204 replies. Standard errors such as BadRequest carry a JSON `_tag`. Append `NoContent` for an empty error reply. A variant with one record uses that record's headers, status and encoding. For a shared status, different media types require a matching Content-Type. The client ignores case and parameters such as `charset`. A status with only one representation skips the media check. Two JSON variants can share a status. Declare the more specific record first as the decoder accepts the first matching schema. `Endpoint.decode_reply_view` applies the same logic to a buffered reply. See `http_response_choices` in [the tests](../tests/codecs.derp). For a stream endpoint the success parameter is the element type. Add buffered successes with `with_buffered` as shown below.

Import `Problem` from `http_api` and derive it on the record. `Budget.decode(bytes, inout issues)` checks the type URI, restores the declared status and title, and validates extension fields. The decoder drops unknown keys by default. Set `endpoint.parse.error` to a policy with `ignore_excess = false` for strict clients. The wire names `type`, `title` and `status` are reserved, including renamed fields.

Use `Option[StrBuf]` for the standard `detail` and `instance` members. Missing or non-string values decode to `None`. A different field type replaces that member and uses its own validation. A record without those fields discards them. An optional extension omits `None` on encode and requires a valid value when present. `problem.message(inout text)` writes the detail, including an empty string, or the declared title when absent. Non-string details use their JSON representation.

`Budget.declaration()` exposes the type URI, status, title, runtime tag, identifier and description. The record name supplies the default tag. Override it with `@http(tag = "...")`. The tag stays off the wire. `problem.encode()` returns an owned JSON buffer. `problem.respond(inout writer)` borrows the value and sends the declared status with `application/problem+json`, even outside a declared endpoint. The reporting policy uses that status.

Use `@openapi(identifier = "...", description = "...")` for the component and the response description. The defaults are the tag and title. `@http(response_status = 422, media = "application/vnd.credit+json")` overrides the declared endpoint's HTTP status and JSON content type. The fixed members of the body and the direct response stay unchanged. `HttpSchema.problem` exposes the declaration beside the endpoint metadata. See [the problem comparison](../tests/problem_errors.derp) for both responses and same-status decoding.

To return a built-in error as a problem, map it to a record with only the fixed members. The record must declare the same status as the built-in error.

```derp
@http(problem = "about:blank", status = 404, title = "Not Found")
@reporter(ignored = true)
@derive(Problem)
struct NotFoundBody {}

let user = Endpoint::[Empty,Item,MappedReply[NotFound,NotFoundBody]].new(HttpMethod.Get,"/user");
```

A registered handler may return `Err(NotFound {})` directly. The client checks the type URI before reconstructing `NotFound` in the mapped reply's `value` field. A different URI produces `CallError.InvalidError`. See [the built-in error test](../tests/upstream_problem.derp).

### Direct errors and validation

`HttpApiError.NotFound.respond(inout w)` and the other standard errors send
an empty response. Use `status()`, `name()` and `ignored()` to inspect the
response and its error-reporting policy in a handler. Standard errors and
problems below 500 are ignored. Request schema errors and payload limits
are also ignored. Body and response header encoding failures are reported.

Use `@reporter(ignored = true)` to let the general error reporter call a
type's `ignored() -> bool` method. The built-in errors opt in. On a custom
problem the derived method uses the declared status, including when a route
overrides the response status. An embedded `reportable` keeps its identity,
severity and attributes. Either policy can suppress delivery. The original
failure remains in the exit. A method alone does not opt a type in.

Explicitly declared error variants still use the
encoding selected in the response enum.

When encoding a client request, field checks run in parameter, payload,
header and query order. URL generation checks only parameters and query fields.

Use `endpoint.decode_reply_with_issues(reply, inout issues)` to retain
buffered reply diagnostics. Header issues use the declared HTTP names.
An undeclared status or unsupported error media type adds a diagnostic
alongside the status carried by the returned `CallError`. The caller owns
the issue collection and any decoded success or remote error.

Use `endpoint.decode_request(req, inout issues)` after matching a route to
inspect failures locally. The returned `HttpApiSchemaError` contains the
first failing location and its cause. The caller owns the issue collection
and any successfully decoded input. `SchemaLocation.wrap` attaches a location
to the result of a custom codec. `SchemaLocation.wrap_effect` maps the error
of a `Computation`, preserving immediate results and suspended evaluation.
`HttpApiSchemaError.is::[T](value)` and `HttpApiPayloadTooLarge.is::[T](value)`
recognize their typed values, the corresponding `HttpApiError` alternatives,
and marker keys in a `JsonDoc`. The marker check tests property presence.
Validate untrusted fields separately. `type_id()` returns the exact marker.

Use `error.format_cause(issues,inout out)` to append the validation messages
and paths to a `StrBuf`. For example, an extra input field produces
`Expected no excess property` followed by `at ["extra"]`. The caller decides
whether to expose those details in a response.

Request failures default to an empty 400.
Body and header encoding failures default to an empty 500. An allocation
failure propagates to the server.

`HttpApiPayloadTooLarge` records the exceeded limit and its configured size.
The upload decoder returns an empty 413 on either a whole-body or an NDJSON
element overflow. `PayloadLimit.MaxBytes.check(limit, received, incoming)`
checks the boundary without adding two potentially overflowing sizes.

### Validation problems

Use `Endpoint[Input, Output, ProblemDetails]` to send a generic 400 for invalid input and a 500 with no details for an invalid output. To return field diagnostics, declare the built-in records on your own error channel.

```derp
@http(responses = true, include_details = true)
enum Diagnostics {
    Invalid(BadRequestProblem),
    Encoding(InternalServerErrorProblem),
    Conflict,
}
```

The client receives `CallError.Remote` with the corresponding alternative. Each issue contains a message and a path of `ProblemSegment.Key` or `ProblemSegment.Index` values. Paths use wire names, for example `["payload","items.v1",1]`. Enable details only where callers may see schema information. Responses already sent to a stream cannot change status.

### Body encodings

For multiple request representations, derive Schema on the individual records and mark the enclosing input enum with `@http(payloads = true)`. The client encodes the selected record directly. `endpoint.request_media(input)` reports its content type. Use the same path, query and header schema on each alternative. For the same media type the first matching record wins, so put the more specific one first. The server returns 415 for an unsupported media type and 400 for invalid input. OpenAPI groups alternatives by content type and uses `anyOf` within each group. See `http_payload_choices` in [the tests](../tests/codecs.derp).

Choose the representation on the request, success or failure record. JSON is the default. Use `@http(encoding = "form")` for scalar fields encoded as form data. Use `@http(encoding = "bytes")` for arbitrary octets and `@http(encoding = "text", media = "text/markdown")` for a UTF-8 document with a custom content type. Text and bytes each require one body field and can carry additional fields in the path, query or headers. Use `StrBuf` for bytes. Text accepts `StrBuf` or an explicit HTTP string codec. The application owns the decoded buffer. The encoder reads the source fields directly. A binary body can contain zeroes and invalid UTF-8.

`http_api.encoding::[T]()` and `http_api.media::[T]()` expose the selected encoding and MIME type. A problem record uses JSON with `application/problem+json`. An absent request content type defaults to JSON. The handler rejects an incompatible content type with 415. The [codec exchange](../tests/requests.derp) exercises text, binary data with a numeric header and a form with escaped delimiters.

An `@http(empty = true)` alternative can share a payload enum with JSON.
The sender omits both the body and its Content-Type. An absent Content-Type
selects the JSON group on receipt. The empty alternative accepts zero bytes or JSON `null`.
The other records decode their own JSON. OpenAPI lists only alternatives
with content. See [the optional request and mapped response](../tests/schema_metadata.derp).

### Inspecting schemas

Use `HttpSchema.payload::[T](method)` for a single declaration. The default
encoding is form data for GET, HEAD, OPTIONS and TRACE, and JSON for body
methods. Explicit encodings retain their declared media. Endpoint reflection
lists body alternatives under `ContractPart.Payload`. Query fields remain
available through `request_field_at`.

- `encoding` and `media` describe the wire representation. `accepts_media`
  compares a Content-Type against the declaration and its aliases, ignoring
  case, surrounding whitespace and parameters.
- `is_no_content_payload()` identifies an empty request. `is_no_content()`
  also recognizes empty replies. `payload_encoding()`, `response_encoding()`
  and `buffered_media()` expose the buffered defaults. Empty bodies default
  to JSON for schema inspection. Multipart response encoding fails.
- `type_id()` returns the Effect key for a header wrapper, stream, protocol
  switch or multipart schema. A `WithHeaders` value has a distinct key
  from its schema. `schema.decode_with_headers_value(doc,node)` checks the
  foreign brand and returns the original node on success. Mapped records
  retain their own domain identity.
- Use `is_stream()` and `is_upgrade()` before interpreting a buffered
  default. A protocol switch has status 101 and exposes `protocol` and
  `header_schema`. `upgrade.set_headers::[H]()` changes the header record
  while retaining the protocol, ordinary responses and upgrade-only setting.
- `MultipartEndpoint.schema_at` describes incremental form parts and
  their limits. An ordinary form record has `multipart_stream` set to false.

For annotated replies `response_encoding()` reports the outer encoding
and `buffered_media()` reports its content type. Registration still checks
that the selected body codec can write that encoding.

### Streaming bodies

A reflected stream exposes `stream_type_id()` even under a header wrapper.
Use `accepts_stream::[V]()` to check a cursor against the element type.
`make_stream(move cursor)` transfers the original owner through either
`Ok` or `Err` without pulling, resetting or re-encoding it. A `ChunkStream`
or self-contained `StreamPlan` carries a failure type, which must match the
declared SSE error. NDJSON permits any producer error. A plain `Stream`
has only the element type. Framing and connection limits apply at transport
time. The [cursor check](../tests/http_properties.derp) transfers a partially
consumed batch and checks its remaining item and terminal error.


Use `StreamBody::[T] { encoding: StreamEncoding.Ndjson, ..default }` for one JSON element per line. This works for strings and numbers as well as records. For raw bytes use `StreamBody::[StrBuf] { encoding: StreamEncoding.Bytes, ..default }`. Use `body.set_element::[V]()` to reuse framing, media types and limits with a different value type. Set `content_types` to `Some(MediaTypes.new(names[..]))` for a nonempty array of `MediaType` aliases. Senders choose the first entry. Raw byte chunks can split or combine the sender's writes.

NDJSON accepts CR, LF and CRLF, including a CRLF split across reads. The default `max_element_bytes` is 1 MiB of UTF-8 per line, excluding its terminator. A BOM counts toward that limit and is removed only at the start of the first line. Empty lines and lines containing only spaces and tabs are skipped after the limit check. Clean EOF completes a final nonempty record. A malformed record stops delivery after the valid prefix. Use `reader.with_issues` after a codec error to inspect validation issues, including invalid UTF-8, invalid JSON and an invalid final line without a terminator. The client reports an oversized line as `CallError.Response` with `HttpClientErr.ResponseTooLarge`.

Use `schema_at(ContractPart.Success, index)` on a direct stream descriptor
or its mounted route to inspect the element type and status. `media_at(i)`
enumerates the declared aliases in order. `encoding.tag()` names the schema
and `encoding.stream_mode()` returns `ndjson`, `uint8array` or `sse`.
Both directions preserve `max_bytes`. The server enforces this limit on
uploads. `header_schema` exposes the separate header schema of a stream
or a buffered `WithHeaders` response. Its `name` identifies a declared
header record and `field_at(i)` returns fields in declaration order. For SSE,
`stream_error` names the in-band failure type and `keep_alive_ms` and
`max_event_size` expose the configured timing and parser limit.
`sse_mode` distinguishes JSON data from full event codecs.
`events.set_events::[Value,Failure]()` replaces both schemas while retaining
the route, aliases, headers, timing and parser settings.
[Service-dependent codecs](routing.md#stream-codecs) keep these wire
contracts while converting the values passed to application code.

When composing reflected declarations, call
`HttpSchema.stream_index(method,part,declarations,inout message)` before
expanding media aliases. Supply one entry per declared alternative. The
result is the index of the stream, or `None` when no stream is declared.
The original entry retains its codecs, status, aliases and header schema.
The validator rejects a second stream even at a different status, a stream
in the error channel and collisions with buffered alternatives. A header
wrapper still counts as a stream. Invalid lists return `SchemaErr.Invalid`
with a diagnostic in `message`. See the
[declaration tests](../tests/upstream_endpoint.derp).

For a protocol switch, call
`HttpSchema.upgrade_index(method,payloads,successes,inout message)` before
expanding aliases. It returns the original success index or `None`. A
switch requires status 101 and its own handshake header schema. A second
switch, another 101, a header wrapper, HEAD, WebSocket, a streaming success
or a streaming upload (including multipart) returns `SchemaErr.Invalid`
with a diagnostic. Check the error alternatives with `stream_index` and
`ContractPart.Error` to reject switches and streams there too.

Each upload alias has a payload descriptor with the same element schema and `max_bytes`. The `max_element_bytes` field is present only for NDJSON. The server selects the schema from the normalized request media type before reading any elements. Stream elements ignore excess properties by default. Set `parse.payload` for uploads or `parse.success` for downloads to override this behavior.

Define `WithHeaders[B,H]` for a buffered success or error with independent body and header records. Put the status on B and mark H with `@http(empty = true)`, using `@http(header = "x-id")` on each field. The response owns both values. Keep B free of projected fields and nested wrappers. An endpoint's `set_payload`, `set_success` and `set_error` replace the corresponding contract and retain the method, path and codec settings. See `http_header_product` in [the tests](../tests/registry.derp).

For reflection without a named header record, build a borrowed field list
such as `let fields = [HttpField.header::[f64]("x-total-count")];` and call
`HttpSchema.with_header_fields::[StrBuf](fields[..])`. Keep the list alive
while using the schema. Its header name is `None`. Each field exposes its
wire key and codec. Use `field.decode_header::[f64](raw,inout issues)`
to read a finite number from the raw header block. Duplicate keys, reserved
headers and nested wrappers are rejected. Typed endpoints use
`WithHeaders[B,H]` to own the decoded record. See the
[header schema test](../tests/upstream_client.derp).

`schema.is_with_headers()` recognizes the independent wrapper.
`schema.mapped_headers()` identifies an application mapping with headers.
The `with_headers` field also includes records with inline header fields.

A registered buffered handler can return an owned `JsonDoc` for a single
JSON success or error body. The server decodes it under the effective
success or error policy and encodes the declared fields. Extra keys are
discarded by default. A strict policy rejects the document before writing
the response. Middleware receives the validation issues at `Body`.

For a `WithHeaders[B,H]` contract, use `JsonResponse[JsonDoc,H]` for a
dynamic body or `JsonResponse[B,JsonDoc]` for dynamic headers. Header
documents use the record's JSON keys. Use `@json(rename = "x-id")` with
`@http(header = "x-id")` to share a wire key. The headers policy controls
excess keys and failures have location `ResponseHeaders`. A mapped
`into_response` can return the same forms. For a response enum, a
`JsonResponse[JsonDoc,H]` tries only wrapped bodies with the same header
type, in declaration order. The server consumes both owners on all paths.

A buffered reply can separate its domain representation from the response schema with `MappedReply[T,Wire]`. The server consumes `T.into_response` and the client calls `T.from_response` after wire validation. The client then checks the resulting domain value using the success or error parse policy. Direct mapping decoders use the default policy. Each transformation returns a `Result` with `SchemaErr` and consumes the argument on either outcome. To run either transformation independently, call `(move mapped).encode()` or `MappedReply::[T,Wire].decode(move wire)`. Use an empty wire record to construct a fresh domain value at decode time, a problem record for fixed problem members, or `WithHeaders[B,H]` for separate body and header codecs. The concrete `Wire` record supplies the status, media type, body and projected headers. The mapping may be an individual alternative of a success or error enum. `schema_at` exposes the wire name and optional domain name. `reply_field_at` on a typed endpoint or registered route reports fields by alternative and body or header index, including wire key, declared type and optionality.

For a mapping through `WithHeaders[B,H]`, `schema.with_headers_annotation`
retains the declared media, encoding and both sets of fields even when an
outer annotation overrides the media. Use `annotation.field_at(part,index)`
for inspection. `annotation.validate(bytes,rawHeaders,options,inout issues)`
runs the wire decoders and the domain conversion and releases the result.
`annotation.bind::[T,B,H]()` checks the concrete mapping and its three
display names. It returns a mapping with `codecs`, `encode(move value)` and
`decode(move pair)`. Binding instantiates the supplied types without casting
any erased value. Plain wrappers have no mapping annotation.

Use `WithHeaders::[B,H].codecs()` to encode or decode each side independently.
`encode_body` and `encode_headers` borrow the input and return an owned byte
buffer. The header block uses HTTP field lines. `decode_body` and
`decode_headers` accept parse options and a validation issue sink. They return
owned values. For foreign JSON, `is_with_headers_value(doc,node)` checks for
the marker key, including a key whose value is null. Decode the fields before
using them.

Wrap a header response in `AnnotatedReply[R,A]` when only one use needs a
different status or media type. For example, `@http(status_literal = "Accepted",
media = "application/vnd.plain+json") struct Accepted {}` sets both on
`AnnotatedReply[WithHeaders[Body,FeedHeaders],Accepted]`. The media type
must use the same codec. Nested annotations preserve earlier fields unless
the outer layer replaces them. With `@http(clear_status = true)` a plain wrapper
inherits the body status and a mapped wrapper falls back to 200 or 500.
For a mapped wrapper, reflection, client dispatch and OpenAPI use the outer
annotations. The server sends the mapping's original body status and media,
as in Effect 4.2.1. A client expecting only the outer status can therefore
reject the actual response. See [the comparison](../tests/composed_contracts.derp).


Set `StreamBody.status` for a byte or NDJSON success, or `SseEndpoint.status` for an event stream. A status on the stream header record takes precedence. If neither supplies a status, the element annotation or 200 applies. Streamed responses require a body-bearing 2xx status. Uploads leave `StreamBody.status` unset.

For a response stream, `H` is a header-only record with `@http(empty = true)` and projected headers, or `()` for no headers. The server calls `head(input)` once before the producer. It can return an HTTP error. NDJSON and byte streams delay sending headers until the first pull succeeds, including an empty stream. The client calls the header visitor before consuming chunks and only on a successful HTTP response. Returning false stops consumption. SSE commits headers before waiting for events.

For demand-driven reading, use `open_stream` on either endpoint. Register
`defer (move reader).close(pool)` immediately. Each `reader.pull(stop,inout cause)`
transfers one owner. A terminal error is returned once. On SSE, borrow
`reader.event_name()` and `reader.last_id()` before pulling again. The
[reader examples](../tests/codecs.derp) pause between elements and cancel
before an invalid buffered suffix is decoded.

`serve_chunks` consumes a `ChunkStream`. Supply a readiness interest if a
source can return `Pending`. The server stops reading while a write is
blocked and releases all unread owners when the connection ends.

- `StreamEndpoint[I,O,X,H]` pairs an `Endpoint[I,O,X]` route with a `StreamBody[O]`. In `serve`, the producer receives the borrowed input, a zero-based sequence and a downstream cancellation view. Return an owned item in `Some` or end with `None`. A failure before the first item selects the ordinary error response. A later failure aborts the connection. In `call`, the visitor borrows one item at a time. Returning false stops reads and reports `HttpClientErr.Stopped`.
- `UploadEndpoint[I,T,O,X]` combines an `Endpoint[I,O,X]` and a `StreamBody[T]`. Mark the parameter record `I` with `@http(empty = true)` so its fields use path, header or query bindings. The separate stream supplies the body. The client calls the producer once per chunk and sends it before requesting the next item. Automatic redirects are disabled on streamed uploads.
- On the server, use `HttpServer.serve_streaming` and lend the incoming `BodyStream` to `serve` alongside your mutable state. The consumer sees each decoded item and the finalizer constructs one result after EOF. The application owns the state and the body stream. Enforce a separate total request limit with `body.max_bytes`. A limit violation yields 413. Mounted routes reject an oversized declared Content-Length before starting the upload handler. Malformed input yields 400. A rejected or malformed suffix can follow a prefix already consumed.

- To read a standalone event object, call `SseEvent::[Data].decode(doc,node,options,inout issues)`. The object requires string fields `event` and `data` and accepts an optional string `id`. Its data string contains JSON for `Data`. The owned result preserves missing and empty IDs separately. Use `(move event).map_data::[T](convert)` to transform the owned data between wire and domain values while preserving the name and ID. A failed conversion consumes the event. Call `encode()` to produce the encoded JSON object and dispose both owners. On the wire the SSE parser supplies the default name before data decoding. See [the standalone codec comparison](../tests/contract_lookup.derp).
- `endpoint.sse()` selects `SseEndpoint[I,O,X,NoFailure,()]` for data or explicit event codecs. The empty `NoFailure` enum (reflected as `Never`) excludes every typed stream failure, including JSON null. Defects and interrupts still travel in the failure event. The HTTP error type stays `X`.
- `SseEndpoint[I,O,X,F,H]` emits JSON events. The default `message` event omits the event line on the wire. Use `X` for the HTTP error and `F` for a typed stream failure. The producer can set `fields.name` and `fields.id` on each pull. The default name is `message`. Return `Pull.Item(value)` to send one value, `Pull.End` to finish or `Err(failure)` to send the terminal `effect/http-api/stream/failure` event. A producer with an idle source can supply a reactor interest to `serve` and return `Pull.Pending`. The server waits for readiness, disconnect or the next optional `keep_alive_ms` tick. A blocking callback must return control to the reactor for ticks to run.
  With a keepalive interval and no readiness source, `Pull.Pending` parks
  until the next deadline or disconnect. A tick emits `: keepalive\n\n`
  before polling the producer again. Mounted routes take an optional
  `SseClock` from the root service record or as the service itself.
  Its `now` and `wait` callbacks must share a monotonic epoch. A successful
  wait means the deadline has arrived. The default uses the system reactor.
  The [idle stream test](../tests/upstream_builder.derp) advances that
  clock by two 15-second intervals and reads the three HTTP chunks.
- For a fixed JSON event name, mark the data type with `@http(sse_event = "person")`. The server supplies that name, the client validates it and OpenAPI records the literal. The failure name is reserved. A full event codec defines its own names.
- A registered data producer can return `Pull[JsonDoc]` for validation against O. If event encoding fails schema validation, the server sends one terminal failure event with a `Die` reason carrying a `SchemaError` defect. The message includes the failing data paths under the effective success policy. A producer's declared F travels as `Fail`. Allocation failures propagate to the server.
- The SSE visitor borrows the event name, optional last ID and decoded value. An absent ID differs from an explicitly empty one. Set `fields.reset_id` for the latter. Use `fields.retry_ms` with `Pull.End` to request a retry. The client delivers the events buffered in the current read and returns `SseError.Retry` with the delay and ID captured at the retry line. The caller decides whether to reconnect. An in-band failure is reported through `SseError.Failure` with ordered `RpcReason` entries. HTTP, cancellation and codec errors use `SseError.Http`. Dispose the error after inspection.
- For an event codec, mark O with `@http(sse_events = true)`. Implement `encode_event` for the fields and UTF-8 data, `decode_event` for a borrowed `EventView` and parse options, and `describe_event` to write the OpenAPI media object's schema. Call `describe_event_schema::[Wire](inout builder,inout out)` inside `describe_event` to derive that schema from the encoded record. Its identifier and annotations apply across all media aliases. See `MeterEvent` in [the tests](../tests/codecs.derp). Enable `dispatch_empty_named_events` to receive named events without data.
- Inside `decode_event`, use `event.decode::[Wire](options,inout issues)` for a record with `event`, `data` and an optional `id`. An absent ID contributes no key, while an explicit empty ID contributes an empty string. After a codec failure, `reader.format_cause(inout out)` formats validation paths. Data-mode issues start at `["data"]`. Event-mode issues already refer to the full record.

The SSE reader replaces malformed UTF-8 with U+FFFD. After each decoded chunk it counts UTF-16 code units in the unfinished line and accumulated data, including one LF per completed data field. The default `max_event_size` is 10,485,760 units. An event dispatched within the chunk no longer counts. A pending overflow yields `SseError.EventTooLarge(limit)` after the completed events. EOF discards an unfinished event or retry line.

The reader validates all SSE events in one read before exposing any of them. A schema error rejects that batch. A decoded failure cause instead delivers earlier events and suppresses later ones. See the [stream parsing tests](../tests/stream_parsing.derp) for split characters, chunk boundaries and terminal errors.

### Mixed bodies on one route

Start with a `StreamEndpoint` or `SseEndpoint` and add a buffered success
record or response enum. Add an upload when the same route also accepts a
streamed request. See [the batch handler and both clients](../tests/mixed.derp).

```derp
let contract = stream.with_buffered::[Total]().with_upload::[ActionInput,u32](StreamEncoding.Ndjson);
```

Use `call` for the buffered input or `upload` for a producer. Mount the descriptor
as a [streaming route](routing.md#streaming-routes) or call `serve_upload` or
`serve_upload_events` directly. The buffered handler and upload
finalizer return `Union.Left(value)` for a buffered reply or
`Union.Right(headers)` to start the producer. On the client the right arm
owns a reader. Close it with `defer (move reader).close(pool)`.
The upload finishes before the response starts. For mixed input alone,
use `upload_endpoint.with_buffered::[Batch]()` and `serve`. For mixed output
alone use `serve` or `serve_events`.

Upload parameters must project the same path, query and headers. Set aliases
and limits on `upload_body`. Input media must distinguish buffered and streamed
codecs. At a shared success status, stream aliases must also be distinct from
buffered media and the buffered body cannot be empty. Only one alternative
per status can declare headers. Check `valid()` before serving.

By default reflection lists the stream last. Set `stream_at = Some(i)` on a
mixed upload or multipart form to insert its media keys after i distinct
buffered media keys. The aliases stay together. For a mixed response, i
counts distinct buffered successes. Repeated response codecs occupy their
first slot. To set both positions, set `stream_at` on the mixed response
before `with_upload`, then set `upload_at` on the exchange. Zero puts the
stream first. Positions beyond the buffered count are invalid.

Mounted routes and reconstructed descriptors retain this order. A stream
success occupies one slot. Buffered status lookup skips streams and upgrades.
OpenAPI lists buffered media before stream media at a shared response status.
See [the mixed exchange](../tests/schema_lookup.derp).

Borrow `payload_map(descriptor)` on a typed endpoint or registered route.
`at(index)` visits distinct media types in order and `index_of(content_type)`
ignores case and parameters. Each entry supplies the first schema, its index
and a count for walking the matching alternatives with `schema_at`. Each
stream alias has its own entry.

For payloads, `schema_at` and `request_field_at` group equal media types in
order of first appearance. Within each group they preserve declaration order.
For example, JSON, multipart, JSON becomes JSON, JSON, multipart.

### Multipart form data

Use `@http(encoding = "multipart")` on a request record to accept a buffered
form through an ordinary `Endpoint`. A body method can accept one such record
alone, as one of several payloads, or alongside a stream with distinct media
types. Multipart responses and custom multipart media types are invalid.

```derp
@derive(std.codec.schema.Schema)
linear struct Rename { pub id: u32, pub title: StrBuf }

@http(encoding = "multipart", max_parts = 8, max_bytes = 1048576)
@derive(std.codec.schema.Schema)
linear struct Upload {
    pub id: u32,
    pub title: StrBuf,
    @json(rename = "attachment") pub file: MultipartFile,
    pub extras: Option[LinearVec[MultipartFile]],
}

@http(payloads = true)
enum Edit { Rename(Rename), Upload(Upload) }
```

With a path of `/save/:id`, both alternatives bind `id` in the path. Pass
`Edit.Upload(value)` to send the form. The client borrows the record and
generates a boundary that avoids its data. `request_media` reports
`multipart/form-data`. If you use `encode_request` directly, use the
`Content-Type` header it appends, including the boundary.

For a caller that owns a complete form, pass an empty-body projection of
the path, query and header fields to `endpoint.multipart::[Params](pool,client,params,inout form,stop,inout cause)`.
The selected endpoint must declare a buffered multipart payload. The group
client takes `multipart::[Params](params,inout form,stop,inout cause)`. Both calls
finalize and borrow the form. Dispose it after the call.

An extended `filename*` takes precedence over `filename`. UTF-8 and
ISO-8859-1 values support percent escapes and an optional language tag.
Malformed escapes, invalid UTF-8 and unsupported encodings fail parsing.

Each `MultipartFile` owns its `filename`, `media` and raw `data` as `StrBuf`
values. Treat the filename as untrusted input. A zero-byte file is still a
file. Empty filenames are skipped on receipt. Parts with media type
`application/json` are text even when named. Use `LinearVec[MultipartFile]`
for one or more files. A text part is a scalar until a second part arrives,
so text sequences require at least two values. Use `None` to omit an optional
field. Numeric and boolean fields use string codecs unless automatic codecs
are disabled. Dispose an owned decoded record with `json_dispose_value`.
A registered handler borrows the decoded value.

Set `path: None` when constructing a file on the client. A standalone
`decode_request` also leaves it empty. During server dispatch each file
has `path: Some(...)` pointing to a private per-request temporary directory.
The stored name uses the last 128 UTF-8 bytes of the basename, dropping
any incomplete leading code point. Empty and dot basenames become `file`.
Collisions get a numbered prefix in arrival order, starting with `0-`.
The original `filename` stays unchanged. Request cleanup removes these
files and the directory on success, failure and stream termination.
Copy any data you need to keep before the handler or response producer
finishes. See [request lifetimes](../tests/request_scopes.derp).

The decoder ignores unknown parts by default. Set the payload slot to
`Some(ParseOptions.strict())` to report them. Use `max_bytes`, `max_parts`,
`max_header_bytes`, `max_field_bytes` and `max_part_bytes` on the record to
override individual `FormLimits` values. Malformed forms and invalid fields produce 400. Exceeding the part count, field size, part size or total body size produces 413. The route buffers the
request before decoding. `HttpSchema.multipart_limits` exposes the parser
limits. `HttpField.file` and `HttpField.repeated` describe each part. OpenAPI
uses binary strings for files and arrays of binary strings for repeated files.
See the [registered JSON, multipart and NDJSON route](../tests/multipart_inputs.derp).

#### Incremental parts and temporary files

`MultipartEndpoint[I,O,X]` reuses an empty-body route for the path, query and header bindings. Use `fields: FormFields.new(parts)` for a slice of `FormField` with a name and optional `file`, `repeated` and `optional` flags. OpenAPI describes file parts as binary strings. Pass an `http_client.MultipartBody` by mutable reference to `call`. The client finalizes it and borrows its bytes until the request is sent. The caller disposes the form.

Use `form.route::[S,A,H](name,notes)` for a registered upload. The registry
copies the field names, flags and limits. Serve the application with
`serve_stream`. The handler's `consume(services,params,part)` borrows each
`FormPart` until the next pull. It can return a declared error immediately.
On success `finish(services,params,stop)` returns the buffered reply at EOF.
The registry disposes the per-request state on both paths.

For a buffered alternative, use `form.with_buffered::[Input]()`. Its type is
`MixedForm[Input,O,X,I]`. The buffered record must share the path, query and
header bindings, and cannot claim multipart/form-data. Implement `handle`
for buffered input. A bound client sends the form with
`method.multipart(params,inout body,stop,inout cause)` and the buffered
alternative with `method.call(input,stop,inout cause)`. See the
[registered forms comparison](../tests/form_routes.derp).

Both direct server entry points take a borrowed `BodyStream`. In `serve_stream` the consumer sees `Field`, `FileStart`, `FileData` and `FileEnd` in wire order and owns the state. The stream exposes individual parts without enforcing the declared shape. The finalizer returns a typed result at EOF. Use `serve` with a local directory for validated buffered forms. The handler borrows `StoredForm.parts` in wire order. Each part exposes its key and media type. A field carries text. A file carries the supplied filename and a separately generated temporary path. Copy any file you need to keep while the handler runs. The server closes and removes temporary files on return, including errors.

`FormLimits { ..default }` allows 10 MiB per field and 16 KiB per header block. Set `max_bytes`, `max_parts` and `max_part_bytes` to enforce additional limits. Like Effect's `maxFileSize`, the part budget includes the leading CRLF and headers on both fields and files. A malformed body yields 400 and a limit violation yields 413. The default field MIME pattern is `application/json`. A matching file becomes a UTF-8 field subject to `max_field_bytes`.

Use `field_mime_types: Some("text/plain, x-book")` on a direct or registered multipart endpoint, or `@http(encoding = "multipart", field_mime_types = "text/plain, x-book")` on a buffered payload. The comma-separated patterns replace the default. Each pattern matches a substring of the part media type, so `x-book` matches `application/x-book`. An empty list disables the override. Registration copies the list and `HttpSchema.field_mime_types` exposes it on the payload. See the [buffered and streaming comparison](../tests/stream_codec.derp).

[The transport test](../tests/requests.derp) contains `attachments`, `events`, `catalog`, `download`, `publish_books` and `upload_file` with both clients and handlers. The same descriptors write `x-effect-stream` metadata in OpenAPI.
