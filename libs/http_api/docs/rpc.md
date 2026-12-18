# RPC contracts, middleware and errors

## Effect RPC over HTTP

```derp
fn numbers() -> Rpc[Add, Sum, Refusal] {
    return Rpc::[Add, Sum, Refusal] { path: "/rpc", tag: "Numbers", id: 33u64, streaming: true, ..default };
}
```

The descriptor carries the stream flag through registration, prefixing,
transport and OpenRPC generation. A unary operation uses `out.succeed(value)`,
including `out.succeed(())` for unit. A stream emits items and calls
`out.finish()` for a successful end. An incompatible producer step fails
before writing the message. Use `rpc.schema().stream()` to inspect the
element and error types. The erased method exposes the same information
through `method.contract()`. The owned `key()` follows the current tag.
Given a stream marker, `marker.codecs::[O,X]()` returns the item and
stream error codecs together. Both types must match, including intermediate
`RpcValue` conversions. The codecs keep the method's parse options.
For a unary descriptor `stream()` returns `None`.

Use `rpc.make_payload::[P](move input)` for a typed constructor. By default
the argument already has the payload type and ownership passes through.
A record marked `@rpc(constructor = true)` supplies its own
`make_payload(own input: P) -> Result[Payload,SchemaErr]` to apply defaults
or reject a construction input. Pass the resulting value to the client.
Wire decoding still uses the declared payload schema.

`set_payload::[P]()` and `set_error::[E]()` retain the success mode.
`set_success::[V]()` selects a unary result, including when applied to a
stream. `set_stream::[V]()` selects a stream of elements of type `V`.
For a stream, `X` is the stream error. Its ordinary error schema is
`Never` and `has_outer_error` is false. To retain the stream error and add
the first outer error use `stream.with_outer_error::[E]()`. This operation
asserts that the descriptor is a stream with no outer error. Use
`set_error::[RpcStreamError[E,X]]()` to replace a complete pair. The
descriptor exposes `E` through `schema().error` and `X` through
`schema().stream()`. A JSON Fail carries the value of `Outer(e)` or
`Stream(x)` directly. Decoding tries the outer type first, so use
distinguishable shapes to retain the origin of a failure. The type
arguments are explicit. Passing just `E` replaces the stream error.
The paired form is for JSON and decoded channels. These operations
preserve the path, tag, ID, parse options, defect codec, middleware and
annotations. Earlier descriptors remain reusable.

Use `rpc.add_error::[E]()` to widen a declaration. It returns a descriptor
whose failure type is `RpcAddedError[X,E]`. A handler returns
`Original(x)` for the previous error or `Added(e)` for the extra error.
JSON carries just the value. Decoding tries the previous type first, so
choose distinct wire shapes when callers need to distinguish the cases.
On a stream the extra error belongs to the outer RPC. The stream retains
its element and failure codecs. Pipelines and annotated methods support
the same operation. The server derives immediate failures from the
exit schema below. Deferred failures retain the method error type.

Use `rpc.serve_chunks` when a handler opens a `ChunkStream`. The open
callback runs once. Each read gets the request and a cancellation token.
A nonempty source chunk becomes one response record. Pending and exhausted
pull budgets wait for the configured delay. The source is disposed on
completion, failure or disconnect. A socket producer can use `out.pull`
with its own retained stream and cancellation token.

Use `group.client::[Input,Output,Failure,ResultType](tag,id,callback)` to
borrow a client contract after prefixing or merging groups. The callback
runs only for a matching payload, result and error, including their wire
types. It receives the registered path, stream mode and parser options.

### Inspecting definitions

Use `rpc.definition()`, `binary.definition()` or `method.definition()`
to borrow a procedure without knowing its payload, reply or service
record. A pipeline or annotated declaration lends the same view to
`with_definition::[R](visit)`. That call can fail while collecting the
middleware list. Registered methods already own that list.

`RpcDefinition[A]` retains the annotation type, tag, path, schema, parse
policy, defect codec and ordered service declarations. Its `key()` follows
the current tag. Use `requires_input::[T](name)` to check the remaining
middleware inputs and `codec_requires(side,name)` to query codec
dependencies. A registered definition also sees the method's installed
codec services. Recover a typed contract with
`descriptor::[Input,Output,Failure](id)`. A mismatched signature returns
`None`. The caller supplies the new request ID.

`is_rpc::[T]()` recognizes native procedures, including registered methods
and erased definitions. Their `type_id()` returns `RPC_TYPE_ID`.
`is_rpc_value(doc,node)` checks whether a foreign JSON object contains
that key, even when its value is null. A positive result alone grants
no access to a handler or codec.

### Typed group clients

Use `group.from_group::[Catalog,Installed,R](installed,use)` to borrow
a record of methods. The group can contain more methods than the record.
Give each field its registered name or set `@rpc(tag = "v.Read")` for
a prefixed tag. Mark streams with `@rpc(stream = true)`. Binding checks
the entire record before entering `use`. A missing method, a different
schema or stream mode, and a mismatched middleware sequence return
`RpcClientBindingError.MissingMethod`, `Contract`, and `Middleware`
respectively.

```derp
struct Installed { pub shift: RpcForClient[Shift,Captured] }

@view
struct Catalog {
    @rpc(tag = "v.Read") pub read: RpcClientMethod[u32,u32,u32,RpcLayer[RpcBase,Shift],Installed,i32,3],
    @rpc(tag = "v.Items",stream = true) pub items: RpcClientMethod[u32,u32,u32,RpcBase,Installed,(),3],
}
```

The method parameters are payload, success or element, request error,
middleware stack, installed bindings, local client error and header capacity.
Each `RpcForClient[M,C]` carries its own copyable `services: C`. The
middleware type identifies its binding. The compiler rejects duplicate
bindings for a selected layer and missing required bindings. Optional
layers without a binding are skipped. A middleware field marked
`@rpc(client_error = true)` declares the local error type. All installed
layers for a method must agree on this type. The registered metadata
exposes `service`, `client_error` and `client_requires` as type names.

With `@rpc(client_requires = true) pub needs: ShiftServices` on `Shift`,
the compiler builds `ShiftServices` from the request and captured records.
Request fields win by name. A missing field or incompatible type fails
at compilation. Pass `()` to use the captured values alone. Without a
requirements declaration the middleware receives its own captured value.

A group method starts with empty RPC headers by default. Call
`client.read.call(request,pool,config,input,stop,inout cause)` or
`client.items.stream(request,pool,config,input,stop,inout cause,visit)`.
Each call allocates an ID and copies `config.rpc_headers` to a private
draft before middleware runs. To include a lexical `CurrentHeaders`
binding, invoke the method inside `config.with_headers::[R,N](|bound| ...)`
and pass `bound` as its configuration. Per-call fields win over inherited
fields, and the original binding survives a nested override. For a
custom transport, `method.send(request,config,input,stop,transmit)` passes
the selected descriptor, edited configuration, payload and cancellation
token to `transmit`. See the [loopback client](../tests/rpc_group_client.derp)
and [Effect comparison](../../../tests/effect/rpc_group_client.mjs).

To look up a single method by its wire tag, use
`group.flat::[Method,Installed,R](tag,streaming,installed,use)`.
It checks the payload, result, error, stream mode and middleware before
lending the selected `RpcClientMethod` to the callback.

On an attached packet protocol, `call_protocol` returns the unary value.
`discard_protocol::[P,D,M]` returns unit after acknowledgement. Its
error type retains transport failures, local rejection and the declared
middleware errors `M`. Use `()` for no middleware errors or an untagged
union containing just those errors. The method's own error is excluded.
A driver annotated with `@rpc(request_context = true)` receives a non-unit
request context through `send_context(context,move packet,stop)` on
requests, acknowledgements and interrupts. The context stays local.

For streaming calls, use
`queue_protocol(request,protocol,client_id,config,input,capacity,stop,use)`.
Pass `None` for the default capacity of 16 or `Some(n)` to set the bound.
Inside `use`, `queue.take(None,stop)` transfers one sendable value, including
an owned string. Dispose owned values after use. `RpcReadError.Done` ends
the stream. A failed submission, middleware rejection or remote failure
arrives as `RpcReadError.Failed` after any buffered values. Dispose that
error after inspection. `RpcReadError.Wait` describes a failed read wait.
Local queue allocation and worker setup can fail outside the callback.

`stream_protocol` takes the same arguments and lends one item at a time
to a visitor. Return false to stop. Both modes acknowledge a chunk once
the queue accepts all its values. Leaving the scope cancels blocked
offers, frees unread values and interrupts any outstanding call.
A malformed chunk publishes the read error and closes the queue before
sending the server an Interrupt. A blocked cleanup write cannot prevent
the reader from seeing the error. The scope joins cleanup before returning
and propagates cancellation received during that wait. Closing the whole
client also stops writes waiting for a reconnect.
See the [worker example](../tests/protocol_names.derp).

### Domain values and tracing

Declare wire types on the descriptor, then apply the domain codecs. For
example, `Rpc::[Add,StrBuf,StrBuf] { path: "/rpc", tag: "Score", ..default }.custom::[Score,Score]()`
transports numeric scores as JSON strings. Implement
`Score.to_rpc(self) -> Result[StrBuf,SchemaErr]` and
`Score.from_rpc(own wire: StrBuf,parse: ParseOptions) -> Result[Score,SchemaErr]`.
Method options override inherited options. With neither, the decoder uses
the default policy. Both JSON and binary conversions receive this policy,
so a resolver can batch work according to `parse.concurrency`. For direct
binary calls use `RpcBinaryCodec.decode_method(bytes,options)`, where
`options` is an `Option[ParseOptions]`. `decode_bytes` selects defaults.
The binary layout stays the same. A `LinearVec` can carry items with
supported binary shapes. The decoder
must release the input on rejection. The handler and client use
`RpcValue[Score,StrBuf]`. Its `value` is the domain score. Dispose owned
results and borrow stream items. The same mapping applies to each typed
failure in the cause. The schema exposes both domain and encoded names.
OpenRPC uses the encoded names and layouts. Set `defect` on the descriptor
to translate the JSON for individual Die reasons. Connection failures
bypass this codec.

`rpc.make_defect::[T](move input)` takes an `Option[T]`. The default
constructor returns the same owner, including native values that have no
JSON representation. `None` represents a missing input. A JSON null is
`Some(doc)` with a null root. For a custom `RpcDefectCodec.construct`,
use `T = JsonDoc`. Passing another type releases the input and returns
`SchemaErr.Invalid`. Construction does not encode the defect.

A second `custom` maps to the first `RpcValue`. For example, a rank can
decode an owned `RpcValue[Score,StrBuf]` and encode back to that type.
JSON values, binary values and binary chunks follow the mappings in
opposite directions for reads and writes. The schema reports the final
domain and underlying wire type. Group client selection checks the complete
chain.

Use `rpc.set_payload::[RpcValue[Score,StrBuf]]()` for the same conversion
on the request. The schema reports `Score` in `payload` and `StrBuf` in
`encoded_payload`. Pass the wrapped score to `request_as`. The registered
handler receives the decoded score in the wrapper's `value` field.

Mark a payload record with `@rpc(primary_key = true)` and implement
`primary_key(self) -> Result[StrBuf,SchemaErr]`. The key is computed from
the decoded payload. It stays off the wire. `rpc.primary_key(value)`
returns an owned optional string and `rpc.schema().has_primary_key`
indicates whether a key is available. See the [rank example](../tests/rpc_binary.derp).

Use `rpc.exchange_traced(inout socket, id_json, options, config, input,
mode, stop, visit)` with `Clock`, `ActiveSpan` and `Tracer` in scope. It
creates a client span under the current parent and propagates the trace
through the final response. The visitor still sees the local parent.
Pass a string or finite number as a JSON literal, for example `"-1.25"`
for a number or `"\"-1.25\""` for a string. Native and JSON-RPC sockets accept both ID types. Generated tickets use
decimal strings.

On the receiving socket use `socket.serve_traced(limits, options, stop,
dispatch, close)`. The dispatcher opens one span per admission. It restores
the same binding for each producer step and the finalizer, then ends the
span with success, failure or interruption. Remote parents require valid
W3C IDs. When propagation is enabled, the server links to its local parent.
Interleaved requests retain independent spans through waits and Acks.
See the [TCP exercise](../tests/rpc_transport.derp).

For explicit control around other transports, build
`let trace = try rpc.tracing(options);` once. Run the entire client
call inside `trace.client(config, |cfg| ...)` using the supplied client
settings. Wrap the server handler with `trace.server(envelope, || ...)`.
Both callbacks return a Result. Keep streaming inside the callback to
measure the full transfer. Sides default to `Both`. `Server`, `Client`
and `Neither` select the other combinations. A client with recording
disabled still forwards the current span unless `propagate` is false.
The span name is `prefix.namespace/tag` with optional components omitted.
Method attributes are applied first, then group attributes. Default keys
`rpc.system.name` and `rpc.method` count toward the four unique keys.
See `score_calls` and `rpc_tracing` in [the tests](../tests/rpc_contract.derp).

By default, derived record codecs project declared fields and stop on
the first validation issue. Set `parse: Some(ParseOptions.strict())`
to reject excess fields and collect all issues. The same choice applies
to request payloads, response values, elements and typed failures.
Arrays and vectors validate nested records with the same options.
Errors include paths such as `$[1].extra`. A scalar mismatch uses `$`.
Issue collection starts at the caller's existing diagnostic count.
Set `report_input` to retain owned JSON snapshots in value-bearing
diagnostics. Set `disable_checks` to skip `schema_check` refinements on
JSON encode and decode. Shape and literal constraints still apply.
`concurrency` bounds outstanding checks per struct, array, tuple or vector.
Zero and one are sequential. Use `usize.MAX` for unbounded admission.
The [cooperative refinement protocol](routing.md) applies on both JSON
paths. Each nested product schedules its own children. The first observed
failure stops pending checks in first-error mode. Collecting all errors
keeps completion order while decoded elements keep input order.
RPC alternatives are tried sequentially. A failed mapped conversion can
report the wire value. The binary serialization service has its own codec.
`rpc.payload(envelope, inout issues)` validates the tag and decodes the
input for inspection before admission. Dispose owned payloads after use.

A single-call HTTP handler decodes `Envelope.parse(req)` once, dispatches by `rpc.matches(req, envelope)` and disposes the envelope after the call. A single path can host multiple named procedures. `Envelope.header` reads RPC metadata, while `RequestView.header` reads HTTP headers. The two sources stay separate. Set `Client.rpc_headers` to send RPC metadata. Both `/rpc` and the trailing slash appended by Effect's HTTP client match the descriptor above.

- For unary calls, `rpc.serve(req, envelope, inout writer, handler)` supplies the typed payload and downstream cancellation to the handler. `rpc.call` returns the decoded value or a typed error.
- For streams, `rpc.serve_stream(req, envelope, inout writer, next)` passes the input, zero-based sequence and downstream cancellation. Return `Ok(Some(item))`, `Ok(None)` or `Err(error)`. Every item is encoded, sent and disposed before the next pull. The client can observe a prefix of values followed by a typed error.
- `rpc.stream(pool, client, input, stop, inout cause, visit)` gives the visitor one borrowed value at a time. Return `true` for more or `false` to cancel. A locally cancelled call returns `RpcError.Transport(HttpClientErr.Cancelled)`. An incomplete HTTP body prevents reuse of the connection. The server checks disconnects before each pull. Pass the supplied cancellation to reactor waits inside the producer so a disconnect also wakes an idle producer.
- `Client.response_limit` limits the collected body of a JSON endpoint or a single NDJSON frame for RPC. The default is 1 MiB. Streams may exceed that limit in aggregate. `timeout_ms` limits connection setup and idle reads independently. It is not a total stream deadline. CPU-bound handlers must cooperate with cancellation.
- The HTTP transport uses socket backpressure. A blocked visitor stops further reads. Once socket buffers fill, the server blocks in the current write instead of fetching more data. The server retains the current serialized frame and the HTTP chunk encoder's temporary buffer. Size individual outputs accordingly.

The single-call and manually dispatched HTTP APIs use Effect 4.2.1 NDJSON
with one or more requests per POST, string or finite numeric
request IDs, nonempty `Chunk.values` batches and a terminal `Exit` for
normal calls. A stream succeeds with JSON null. The HTTP transport has no
per-chunk Acks. Use the duplex protocol below when the producer must wait for
explicit acknowledgements.

### Scoped HTTP client and server

Use `RpcHttpClient::[C].layer::[T](pool, config, path, codec, options, tracer, use)`
to share an endpoint across callers. Choose `RpcSerialization` for JSON or
`RpcBinarySerialization` for binary frames. `T` is the tracer type. Only a
binary client instantiates binary codecs for its methods. The layer owns the request queue and
workers for the duration of `use`. It copies the destination, HTTP headers,
security settings and timeouts from `config`. In the callback, call
`rpc.exchange_http(live, metadata, input, mode, stop, visit)` with a
matching path. The per-call `Client` supplies RPC headers and trace fields.
The client allocates the ID. Each caller decodes its own replies and runs
its visitor. A method's parse options take precedence over the codec's.

`RpcHttpOptions.window_ms` defaults to `None`. Each call then has a separate
POST, and cancellation or a visitor returning false aborts the exchange.
With `Some(ms)` the first submission starts a window. Reaching `max_size`
closes it early. Zero drains immediately available calls. A busy worker
groups queued records by their original submission times. The defaults
allow 256 queued calls, 256 calls per batch, two workers, 1 MiB per encoded
request and 16 queued responses per call. Workers can send a new POST
while an earlier response is streaming. A full reply queue backpressures
its POST. Leaving one call closes its queue and keeps the shared POST alive.
Call `live.shutdown()` to stop admission while other callers still hold
the client. This wakes pending callers, closes the queue and signals
cancellation to active POSTs. A request still encoding its payload cannot
join a later window. Exiting the layer also runs shutdown and joins all
workers, including those still cleaning up after cancellation. See the
[shutdown race](../tests/rpc_http_protocol.derp).

Set `RpcHttpOptions.transform_client` to wrap each POST. The callback
receives the assembled `http_client.Request`, the worker's cancellation
token and a scoped `next` function. It runs once for the complete batch.
Pass a modified request to `next` to set transport headers or change
the destination. Return the owned streaming response or an
`HttpClientErr`. Dispose the response if you reject it after `next`.

For framed responses, `RpcHttpOptions.check_chunk(response, stop)` runs
after each successful body read and before decoding. An empty
`response.chunk()` marks the end of the body. Return `Ok(())` to continue
or `Err(move reason)` to fail unfinished calls with the adapter's
`RpcProtocolError`. A read failure from the HTTP transport still surfaces
as `RpcError.Transport`.

Completed calls keep their results if the body ends early. Each missing
reply produces a protocol error with its own request as the cause.
Transport and parser errors affect only the unfinished calls in that
POST. An incoming `Defect` ends all pending calls on this client, even
across concurrent POSTs. A `ClientProtocolError` carries a serialized
`RpcClientError`. Its optional `requestIds` restricts delivery to those
pending IDs. Duplicate and unknown IDs have no effect. A stream drains
its queued chunks before observing the error. A slow visitor cannot
block delivery of that error to other callers. Later calls can reuse
the client.

Use `RpcProtocolError.defect(message,cause_json)` to build a client
defect from a JSON cause. For an object with a string message, the wire
value keeps its name and nested cause and drops its stack. Invalid JSON
returns a schema error. Borrow `encoded()` for the wire value or call
`message(inout text)` for the public message. Copies made by `clone()`
and delivery to multiple callers share immutable storage. Use
`first.ptr_eq(second)` to check [instance identity](../tests/rpc_error.derp)
and dispose each owner separately.

For ordinary discard, a successful Exit acknowledges admission. The
client keeps the POST alive until the response ends so returning early
does not interrupt the handler. A subsequent body error still fails the
discard. Strict JSON-RPC rejects streaming methods and sends discard as
a notification. Notifications complete on a successful HTTP status.
A notification-only POST releases the response without reading the body.

For a batch with valid W3C trace and span IDs, the tracer records a root
`RpcClient.batch` span with `batchSize` and one link per distinct span ID.
Any sampled link selects sampling. With no links the client skips the span.
The batch parents an HTTP client span for the POST. Its `traceparent`
replaces any previous value before `transform_client` runs. The
[peer test](../../../tests/effect/rpc_http_protocol.mjs) compares the
header on the wire with that span's IDs and sampling flag.

A failed TCP connection returns `RpcError.Protocol`. Its `HttpError`
contains a `TransportError` reason with the method and destination.
The diagnostic strips query parameters and fragments and hides an
address containing user information. Cancellation and shutdown retain
their separate `RpcError.Transport` cases.

Use `RpcMount::[S,N,R].make(path, codec, options)` to select the route
when wiring the application. `RpcMountOptions` defaults to WebSocket GET.
Set `transport: RpcHttpTransport.Http` for POST. Each mount owns a receiver.
Run `mount.layer(move services, routes, server_options, stop, use)` around
the listener and dispose the mount after leaving the layer. Call
`mount.handle_or(req,inout writer,next)` to delegate another path or
method to the next handler. The final `handle` returns 404 on a miss.
The [loopback example](../tests/rpc_runtime.derp) mounts both transports.

Create `RpcHttpServer::[S,N,R,C].make(path, codec, buffer, limit)` with
the outbound queue capacity and the maximum record count per POST.
Choose `C = RpcSerialization` for JSON protocols or `C = RpcBinarySerialization`
for SchemaBinary. The [binary HTTP test](../../../tests/effect/rpc_binary_http.mjs)
sends two requests per POST with and without schema fingerprints. Each
binary reply is already framed. An empty framed POST returns an empty 200.
An invalid binary envelope returns a Defect frame before route dispatch.
Call `server.layer(move services, routes, options, stop, use)` and pass
`server` to `HttpServer.serve_on` inside `use`. The layer installs the
concurrent RPC receiver. Each POST has a distinct peer. HTTP headers
precede the RPC header pairs. HTTP disables chunk Acks and RPC parent
propagation. Handlers can block independently within the server's admission
limits. EOF drains them and a lost downstream interrupts unfinished work.
Framed responses stream as packets arrive. `RpcMountOptions.stream_buffer_size`
defaults to 16 queued packets per POST. When the queue fills, the next
send waits for the HTTP writer to take a packet. The writer may already
hold one packet and the socket may buffer more bytes. Use `usize.MAX` for
unbounded buffering. Whole responses always buffer all replies in memory
until the end of the POST.

Use `server.response_stats(peer)` to inspect a POST's queue capacity,
occupancy and waiting senders. It returns `None` after the writer detaches.
If the peer disconnects while `protocol.send` waits for space, the server
drops that packet and the sender can continue sending to other peers.
Cancelling the sender itself still aborts the send.

Use `server.with_protocol::[A](use)` to borrow the same
`RpcServerProtocol` used by the HTTP handler. Inside the layer, inspect
`protocol.client_ids()` and `protocol.options.supports_notifications`.
A framed response can carry a server notification before the final
reply. Send it with `protocol.request(peer, method, config, value,
Delivery.Notification, stop)`. The peer only exists for its POST.
A whole response drops raw server notifications and the typed request
API rejects them. Set `RpcHttpOptions.on_request` to inspect incoming
server requests. This synchronous observer borrows the packet and
cancellation token on the receiving worker. Use `packet.envelope()`
to retain a decoded request. A notification never consumes the pending
call's ticket, even when their IDs match.

An unknown tag, invalid payload or invalid header pair produces a failed
exit for the affected ID. Invalid notifications are silent. An invalid ID
produces a defect while valid siblings still run. A body the parser rejects
produces one serialized defect. Exceeding the record limit returns HTTP 413.

The HTTP writer commits the status on the first encoded frame. A dispatch
failure such as a decoder allocation error reaches `handle` as
`ServerError.System(code)`. Before the first frame, `HttpServer` returns
500. Once streaming starts, it closes the connection without a final
chunk. The reader sees an incomplete body. A successful POST with no
frames returns 200 with an empty body.
See the [framed server tests](../tests/rpc_http_server.derp) and
[live client and server tests](../tests/rpc_http_protocol.derp).

### Manually dispatched HTTP batches

Use `RpcGroup.serve` for a shared endpoint. Its default limit is 256 records.
Use `serve_batch` to set a different maximum. The server checks envelopes,
paths and duplicate IDs before running handlers. Numeric 9 and string "9"
are distinct IDs. Numbers compare as binary64 values, so 9 and 9e0 name
the same call. Use strings for exact identifiers above the safe integer range.
A malformed payload or unknown method in a multi-call POST
returns a defect for that ID. A malformed envelope rejects the whole POST.
Each ready call produces at most one frame per round. A handler can request a
delay with `wait_ms`. Blocking inside a handler stalls the other calls.

Create a `RpcHttpBatch` with request and byte limits. Each `rpc.enqueue`
encodes one input and returns a typed ticket. Remove an unsent record with
`batch.cancel(ticket.request_id())`. For multiple producers, use a bounded
`RpcHttpQueue` for one path and submit with `rpc.submit`. The dispatcher calls
`queue.collect(max_size, window_ms, deadline, stop)`. The first dequeue starts
the timer. A full batch or queue closure ends the wait. Zero milliseconds
drains only immediately available records after the first. Close the queue
to release waiting producers and drain the remainder before disposal.

Call `batch.flush` with the shared HTTP client configuration and a cancellation
token for the entire POST. The callback receives the ID and a borrowed JSON
document. Match the ID and call `ticket.http_part` with that call's own token.
Return false to stop delivery for this ID. HTTP has no per-request interrupt,
so the server can keep executing. A transport failure leaves unanswered IDs
visible through `batch.pending`. The dispatcher must notify those callers.
The batch never replays requests. See the [dispatcher and tests](../tests/rpc_http.derp).

## Background socket calls

Use `RpcClient.background::[S](capacity, options, source, connect, body)`.
The reader calls `connect(source, stop)` for each fresh socket. Observe
`stop` during acquisition. Returning from `body(live)` cancels and joins
the reader. For caller-driven reads, use `RpcClient.open` and tickets.

Inside the scope, concurrent callers use
`rpc.exchange_live(live, config, input, delivery, stop, visit)`. With
`Delivery.Call`, unary calls return `Some(value)` and streams return `None`
after the last batch. Notifications complete after a successful write.
Discard waits for an acknowledgement on native sockets. Strict JSON-RPC
writes a notification and completes locally. Both modes return `None`.

Each visitor runs on its caller. Returning false or cancelling a wait
releases that call and requests an Interrupt for a sent call on a transport
with control messages. The reader sends Ack after the whole batch is
accepted. A protocol error with `requestIds` fails only the matching pending
calls. An unaddressed error or malformed line fails all sent calls.
A later valid record can still be read on the same connection.

Use a group method's `exchange_live` with the request services as the
first argument to run middleware on the supplied header snapshot. With
`exchange_live_codec` the service codecs convert the request, successes
and declared errors. The caller converts a complete chunk before invoking
the visitor. An invalid item cancels the stream without publishing any
part of that chunk or granting further credit.

Use `live.listen(id, receive, body)` for reverse requests. Each listener ID
must be unique within the active scope. The reader snapshots the listeners
in registration order and lends each callback the envelope outside the
routing lock. A listener can copy or enqueue data for later work. Waiting
for another reply on this reader inside the callback would block progress.
Leaving the scope removes the listener from future snapshots.

Use `live.listen_responses(id, receive, body)` for connection defects,
protocol errors and chunks or exits without a pending owner. The callback
borrows an `RpcPacket` and the reader's cancellation token. Both kinds of
listener share the same ID namespace. The reader captures recipients as
it marks affected calls terminal. A listener joining during delivery can
receive the very next frame, even from the same socket read, and skips
the earlier defect. See the [socket tests](../tests/rpc_duplex.derp).

A disconnect fails unresolved calls. New calls see that error until the
next open. Use `live.await_connected(deadline, stop)` to wait for recovery.
Retries start at 500 ms and grow by 1.5 up to 5 seconds. Set `retry` to
choose a delay or return `None` to stop. With `retry_transient_errors`,
queued calls can wait through initial open failures. The observer receives
`Disconnected` before `on_transient_error` reports a failed acquisition.
This hook returns `Exit[(),(),HttpClientErr,1]`. On failure the observer
receives `TransientHookFailed(cause)`. The original acquisition error drives
the retry policy and reaches waiting callers when retries run out.
A successful open emits `Connected`. Sent calls never replay.
A WebSocket reconnect creates a fresh parser. Incomplete messages stay
private to the WebSocket reader across wakeups. During a blocked TCP or
Unix socket write the owner routes inbound frames and resumes at the first
unsent byte. WebSocket and standard stream writes still use complete
transfers. See the [duplex tests](../tests/rpc_duplex.derp).
See the [reconnection test](../tests/rpc_transport.derp) and the
[connected socket comparison](../../../tests/effect/rpc_connected.mjs).

## Custom transports

Create a `RpcClientProtocol` or `RpcServerProtocol` with options and an
owned driver. The driver receives `send(own packet, stop)`. Its result
is `Result[(),WaitError]`. Server drivers also implement `end(ClientEnd)`.
For a scoped receiver call `protocol.listen(move receiver,until,stop,use)`.
On a client supply the peer ID first. The protocol owns the receiver
during replay and live delivery, detaches it on return or error, and
releases it after the last in-flight call. Use `protocol.inbox.run` for
a shared receiver and a long-running loop. Pass incoming packets and
their owned context to `protocol.write`. The
[two-client example](../tests/rpc_protocol.derp) uses an in-memory queue.

Register each peer with `server.connect(id)`. Keep IDs unique until all
admitted messages for that peer have drained. A remote close calls
`disconnect(id)`. A local close calls `end` and also notifies the driver.
Both remove the ID and publish one event to `next_disconnect`. A send
admitted before removal may complete. Dispose snapshots from `client_ids`.

`client.request` returns a typed route. Use distinct request IDs for
concurrent calls by one client. Different clients may reuse the same ID.
`route.read` checks the peer before parsing a response. Each packet owns
its bytes and any transferred buffers. Set `supports_transferables` on
a driver that can move those buffers. The initial message lives with the
server.

Both `client.codec_for::[T,K]()` and `server.codec_for::[T,K]()` create a
codec for a value inside a transport message. The default `K` is
`RpcCodec[T]`. It uses `options.codec_for::[T]()` with the selected JSON
parse policy or binary frame limit. A driver marked
`@rpc(codec_factory = true)` implements `codec_for[linear T](self,options:
RpcProtocolOptions) -> K`. It can select a different codec type and supply
services from its own state. The codec must outlive the driver borrow.
Use it to fill and read the payload holes of a custom transport. The
built-in JSON request helpers use the method descriptor directly.
See the [two endpoint factories](../tests/rpc_formats.derp).

For a fiber with a dedicated reply queue use
`client.exchange(client_id, method, config, input, fiber, options, receive, visit)`.
The receiver takes the cancellation token and returns an owned packet or a
`WaitError`. The client checks the peer and ID, decodes the whole chunk and
sends an Ack after delivery when supported. It creates a client span and
respects the driver's span propagation setting. A failed wait or abandoned
chunk triggers a best-effort Interrupt outside the cancelled context. The
packet retains distinct named senders from the full fiber journal in
first-seen order. Anonymous requests add no IDs. The wire message carries
only the request ID.
A terminal remote failure or defect ends the call without an Interrupt.

### Automatic reply routing

For a packet driver `D`, construct a
`RpcClientProtocol[(),RpcClientReceiver,D]` and run
`RpcClientReceiver.layer::[D](protocol,id,on_request,stop,use)`.
The driver delivers incoming packets through `protocol.write((),move packet,stop)`.
The layer attaches the client before replaying buffered packets. Inside
`use`, call
`rpc.exchange_protocol::[D](protocol,id,config,input,delivery,stop,visit)`.
The group method takes request services first and uses the ID and headers
that passed through its client middleware.

The receiver registers each call before sending, so the driver may reply
synchronously. Each call waits on its own mailbox. A completed chunk
visitor grants one Ack when enabled. Stopping early interrupts a pending
request. An Exit only settles its matching call. A protocol error can
select several request IDs, and a defect fails every pending call on the
client. Reverse requests go to the optional synchronous observer even
when their ID matches a pending call.

A terminal broadcast detaches its selected calls under the registration
lock. Completion never calls a visitor while the lock is held. When one
caller interrupts delivery and retries, the other selected calls still
receive the original failure. The retry has a fresh ID. Selected calls
share the same `RpcProtocolError` identity.

A terminal failure interrupts a pending driver write and preserves the
received error. Successful discard acknowledgements wait for the send to
finish because interrupting that send could cancel the remote handler.
Drivers must observe the supplied cancellation source during blocking
writes. A caller with two wake descriptors uses a temporary relay joined
before the send returns to the caller.

Stopping a reader sends a matching Interrupt outside its cancelled scope.
Detaching the client wakes pending readers and interrupts any cleanup
write still waiting for a reconnect. See the [blocked write and disconnect
checks](../tests/rpc_protocol.derp).

### Shared worker runner

`RpcWorkerLink::[S,N,R].make(move initial)` returns a client protocol
paired with an in-process runner. Dispose that protocol after leaving
`RpcWorkerLink::[S,N,R].layer(client,move services,routes,options,stop,use)`.
The layer starts the serialized server with root services `S`, route
record `R` and worker limit `N`. Its callback receives the server and can
read `server.initial_message.read::[T]()`.

Inside that callback, `RpcWorkerLink::[S,N,R].client(client,id,on_request,stop,use)`
connects one peer and installs its receiver until the callback exits.
Multiple peers share the same server. Chunks and exits go to the owning
peer. Server requests and defects reach all attached clients. A discard
stays on the runner until the handler exits. The
[worker example](../tests/rpc_worker_link.derp) calls a unary method
from a stream visitor while the stream awaits credit.

Use `RpcWorkers` for a pool of native workers on private socket pairs.
The pool replaces a failed runner on admission and propagates a decoded
Defect to pending calls across workers. The shared link runs one server
for the scope of the layer. Mark byte fields with `@rpc(transfer = true)`
to collect [owned transfer buffers](workers.md) for capable drivers.

### Serialization services

Bind the format where you open the transport. Every call to
`CurrentRpcSerialization.make_parser()` returns an independent
`RpcParser` owner. Bind either `RpcSerialization` or
`RpcBinarySerialization` to the same interface.
Keep that owner for both reading requests and writing their replies.

```derp
let format = Serialization {
    framing: Framing.Lines,
    rpc: Some(JsonRpcOptions { strict: true, ..default }),
    max_buffer_size: 65536usize,
    ..default
};
let service = RpcSerialization { format, ..default };
with CurrentRpcSerialization = service;
var parser: RpcParser = CurrentRpcSerialization.make_parser();
defer (move parser).dispose();
let options = RpcProtocolOptions.socket_server();
```

Import `Serialization`, `Framing` and `JsonRpcOptions` from
`std.protocol.json_rpc` and the service and protocol types from `http_api`.
Omit `rpc` for native JSON, and use `Framing.Whole` for a transport that
already delimits messages. A custom `media_type` can borrow its bytes from
the binding scope. `CurrentRpcSerialization.content_type(inout out)`
appends the selected media type to an owned string.

Use `Serialization.codecs` to change the JSON representation of a payload,
an entire nonempty chunk, an exit or a connection defect. Routing fields
keep their usual representation. `CodecBinding.Default` leaves values intact.
`CodecBinding.Bound(codec)` selects a pair of transformations.
`CodecBinding.Factory(make)` selects them at construction of an HTTP layer
or socket server. A factory returning `None` selects ordinary JSON.
Call `RpcSerialization.bind()` to freeze this choice earlier.

Each `JsonCodec` callback borrows a document and node and writes exactly
one JSON value into the supplied buffer. Encoding runs after typed conversion.
Decoding runs before typed conversion. Use `RpcValue[Domain,Wire]` for a
type-specific mapping. The [live HTTP test](../tests/rpc_binary_server.derp)
wraps values in JSON strings and checks two independent factory bindings.

`RpcProtocolOptions.socket_server()` enables acknowledgements when the
format supports control messages. `http_server()` enables notifications
only with framing and disables acknowledgements and span propagation.
Both capture the service's parse options. For SchemaBinary, their
`binary` field holds the complete `RpcBinarySerialization` recipe.
`options.codec_for::[T]()` uses that snapshot after the binding ends.

Use `parser.decode(bytes,on_json,on_binary)` to borrow a document and node
or a binary envelope. `decode_reporting(bytes,report,on_json,on_binary)`
reports malformed lines and invalid JSON-RPC messages while continuing
with valid frames. `RpcFrameError.NdjsonDecodeError` retains the exact
`JsonErr` from the line parser. `error.cause()` returns it for that case
alone. A malformed whole JSON document is a separate error.

`parser.encode::[T](message,inout out)` takes a `JsonDoc` for JSON or an
`Envelope` or `Slice[Envelope]` from `std.protocol.rpc_binary` for binary.
An empty binary batch returns `Ok(false)`. To use the underlying parser
directly, match the owner as `RpcParser.Json(parser,framed)` or
`RpcParser.Binary(parser,limit)` and dispose the extracted parser after use.

Inspect the encoded union with `RpcEncodedSchema.tag(index)` and
`RpcEncodedSchema.field_at(tag,index)`. Both start at zero and return
`None` at the end. `RpcEncodedSchema.make(properties)` takes a borrowed
record of uniquely named `RpcProperty` values including a text `_tag`.
It validates the required fields, header pairs and optional true flags,
projects away unknown properties and returns a borrowed binary envelope.
The payload, chunk values, exit and defect must already be bytes.
A client protocol error belongs to the local client and has no wire tag.
See the [wire comparison](../../../tests/effect/rpc_formats.mjs).

For standalone payloads use `service.codec_for::[T]()` on either
`RpcSerialization` or `RpcBinarySerialization`. Call `encode(value)` to
obtain owned bytes, then `decode_bytes(bytes)` to read a complete value.
JSON also supports decoding a document node with an issue collector.
The binary service owns the frame limit, defaults to 16 MiB and makes
a fresh `BinaryParser` per connection. The envelope always carries its
schema fingerprint. The default payload codec uses evolving records,
including on `BinaryRpc` and `BinarySocket`. Set `fingerprint_payloads: true`
on the typed method at both ends to check positional payloads. Pending
socket calls remember the setting used at dispatch. A chunk uses the
fingerprint of a nonempty array, with its required first element.
A stream or discard acknowledgement checks an Exit with a void success.
Use an empty enum such as `enum NoFailure {}` for the default `Never`
error of an infallible method. Unit maps to `Void`, which has a different
fingerprint. The [typed exchange](../../../tests/effect/rpc_binary_typed.mjs)
covers both modes. The [routing comparison](../../../tests/effect/rpc_binary_routing.mjs)
interleaves them on one socket. The
[concurrent server](transports.md#serving-concurrent-binary-requests)
uses the selected serialization for all its routes and connections.
Its workers share the normal RPC middleware, acknowledgement, cancellation
and completion paths.

Use `RpcBinarySerialization { fingerprint_payloads: true,..default }`
for positional payloads. Both peers must select this mode. The decoder
checks the frame limit, mode and layout fingerprint before constructing
the result. The layout uses the wire type of a mapped `RpcValue`, integer
varints, numbers, booleans, strings, fixed tuples and records. Optional
record fields use a presence bitmap in field ID order. See the
[payload comparison](../../../tests/effect/rpc_fingerprint.mjs).

### Binary payload shapes

Use `@binary(date)` on an `i64` or `Option[i64]` field for Effect's
`Schema.Date`. Store Unix milliseconds between −8640000000000000 and
8640000000000000 inclusive. Both directions check the range. The eight
little-endian bytes match a signed fixed-width integer, but a Date has
its own fingerprint. Omit `@binary(fixed)` and `@rpc(literals)` on this field.

Both payload modes accept tagged and untagged unions, recursive records
and fixed-width fields. For example, these types describe a tree of edits.

```derp
struct Update { @binary(fixed) pub key: u64, pub count: i32 }
enum Edit { Set(Update), Clear }
linear struct Node { pub edit: Edit, pub children: LinearVec[Node] }
```

On the Effect side, use `Schema.Union` of `Schema.TaggedStruct("Set",
{ key: SchemaBinary.uint64, count: Schema.Int })` and
`Schema.TaggedStruct("Clear", {})`. Each variant takes zero or one record.
The variant name supplies the literal `_tag`. The record contains only
the other properties. Use `@json(untagged)` and one payload per variant
when the schema has its own discriminants or distinct wire kinds.

```derp
struct Draft {
    @rpc(literals = "[2]") pub version: i32,
    @rpc(literals = "[false]") pub live: bool,
    pub value: i32,
}
struct Published {
    @rpc(literals = "[2]") pub version: i32,
    @rpc(literals = "[true]") pub live: bool,
    pub value: i32,
}
@json(untagged)
enum Revision { Draft(Draft), Published(Published) }
```

In the matching Effect structs, use `Schema.Literal(2)` and
`Schema.Literal(false)` or `Schema.Literal(true)`. Each required field
with one declared string, number or boolean literal contributes to the
selector, along with any implicit `_tag`. Record keys use their wire names
in UTF-8 byte order. The encoder checks all literals and omits these fields
from the selected record. The decoder restores them. A tuple uses numeric
slot indices and carries the literal values in its payload for validation.
Standalone records and record runs keep their literal fields.

Optional keys and sets such as `@rpc(literals = "[404,410]")` stay in
the payload. For a union of scalar literals, group values of each kind
in one untagged alternative, for example `@rpc(literals = "[404,410]") Code(i32)`.
Numeric literals use Effect's number layout. Two plain numeric alternatives
are ambiguous even with different widths. Effect also rejects two plain
records and duplicate sentinel hashes.

Nested alternatives such as `RpcAddedError[RpcStreamError[i32,bool],Edit]`
share a single selector. Empty enums contribute no members. A sole plain
scalar uses its own encoding without a selector. Evolving frames identify
each member by wire kind or by the hash of its complete set of literals.
An unknown member in an optional field becomes `None`.
A required field or a standalone value rejects it. Fingerprinted frames
use canonical positions, so reordering alternatives preserves the wire
layout. Changing the set of members changes the fingerprint.

Use `Schema.Array(Schema.suspend(() => node))` for `children` in the
recursive Effect schema. Each array of records has its own row shapes
and string references. Decoded trees own their children and strings.
Release them with `json_dispose_value::[Node](move node)`. The codec
bounds nesting at 512 levels. Recursive layouts hash the distance back
to the active ancestor.

Apply `@binary(fixed)` to an `i32`, `u32`, `i64` or `u64` record field or
tuple slot. Optional record fields keep the annotation when present.
The matching Effect schemas are `SchemaBinary.int32`, `uint32`, `int64`
and `uint64`. The 64-bit schemas take JavaScript `bigint` values. All four
use little-endian bytes. Keep signedness consistent across peers because
the evolving format cannot distinguish signed and unsigned fixed fields
of the same width. Unannotated integers retain the safe `Schema.Int` range.
See the [DerpL examples](../tests/rpc_binary_shapes.derp) and
[Effect comparison](../../../tests/effect/rpc_binary_shapes.mjs).

### Packet dispatch

For an explicit ID use `rpc.request_as(id_json,config,input,delivery)`.
With SchemaBinary set `BinaryRpc.request_id` to `Some(RequestId.Number(n))`
or `Some(RequestId.Text(text))` from `std.protocol.rpc_binary`. The default
uses the descriptor's decimal string ID. Replies and socket control frames
use the selected ID, including its type.

A decode visitor can call `RpcPacket.from_node(client_id,doc,node)` to
own a message beyond the visit. Call `packet.envelope()` to retain the
request and its transport peer. A JSON field named `clientId` cannot change
that peer. For a single step, call `rpc.respond` and then
`request.response(message)`. Write the resulting packet with the extracted JSON parser using
`response.encode(inout parser,inout out)`. Only the body goes on the wire.
Dispose each packet and the request and message owners.

For a registered group, `request.dispatch(group,services,stop,send)`
selects the method by tag and runs one producer step at a time. Each step
decodes the payload and enters the middleware. The next offset advances by
the number of values emitted. The callback owns its packet and returns
`Result[(),SchemaErr]`. An error stops further pulls. Dispatch checks
cancellation between steps. Use the socket scheduler for parked producers.

Notifications run silently. A discard sends one unit acknowledgement
after the first step, even if the handler failed. A middleware denial
before entry sends the rejection instead. Dispatch drains any remaining
stream steps without sending more packets.

On the client, `rpc.read_response(request,packet,stop,visit)` checks the
peer, method and request ID and borrows each decoded stream element during
the visit. A connection defect applies to the peer without a request ID.
Use `request.ack()` after consuming a chunk or `request.interrupt(ids)`
to stop an ordinary call. The sender IDs stay in the local packet.
See [typed packet dispatch](../tests/rpc_binary.derp),
[the packet round trip](../tests/rpc_serialization.derp) and
[parser behavior and limits](transports.md#duplex-rpc-over-tcp).

## Server-originated requests

Use `server.request(client_id, method, config, value, delivery, stop)` on a
custom server protocol to address a connected peer. A socket owner can use
`socket.send_request(method, config, value, delivery, stop)` between reads.
To choose the wire ID, call
`socket.send_request_as(method, id_json, config, value, delivery, stop)`
with the same literal rules as `exchange_traced`. These methods return
once the driver accepts the request. They reserve no ticket. Effect 4.2.1 includes requests in
`FromServerEncoded` and has no corresponding reverse reply in
`FromClientEncoded`. A server-sent `discard` flag does not solicit an Ack.

For a caller-driven socket client, handle these messages one frame at a time
with `client.dispatch(stop, on_request)`. This works with zero pending calls.
The callback receives an owned `Envelope`. Decode its payload with the
matching method, then dispose the envelope or move it into a queue.
A callback error returns to the dispatcher and leaves pending tickets
intact. A routed chunk or exit returns `Some(request_id)`. Requests,
Pong and late replies return `None`. Use `ticket.ready(client)` before
pulling if every server request must reach the callback. A blocking
`pull` drives the ordinary typed reader, which skips server requests.
The same rule applies to single exchanges, typed binary reads and manually
dispatched HTTP replies. In the scoped HTTP client, set
`RpcHttpOptions.on_request` to observe each incoming request. A server
request cannot acknowledge a chunk or complete a call, even if it carries
the same ID.

For several listeners on one socket, call
`protocol.broadcast_request(request, stop, make_context)` inside the
callback. It snapshots active client IDs and passes a fresh packet and
the context returned by `make_context(id)` to each inbox in order.
An error stops delivery. Earlier deliveries remain valid. A custom
transport with an explicit destination can instead use `protocol.write`
for that peer. The [protocol tests](../tests/rpc_protocol.derp) cover
listener removal, requests retained after dispatch and colliding IDs.

## Protocol receivers

Use `RpcServerInbox[C,T,S,N]` when a transport can send messages before
its receive loop starts. Pass the context and message by ownership to
`write`. Supply an `Arc[S]` to `run`. Its `receive(context, message, stop)`
method borrows both values and returns `Result[(),WaitError]`.
The first loop replays queued messages in order, including arrivals during
replay. A failed replay keeps the whole queue for the next run. Up to
`N` competing loops can wait on the semaphore.

`RpcClientInbox[C,T,S]` separates queues by client ID. Its live callback
can run while older messages are still being replayed. A duplicate active
ID returns `WouldBlock`. Dispose the snapshot returned by `client_ids`.
On cancellation the ID is removed even during replay. Effect 4.2.1 can
leave it registered in that case, as shown by the
[interruption test](../../../tests/effect/rpc_inbox.mjs).

Callbacks run outside the routing lock and can overlap. Detaching a
receiver prevents new calls and lets already pinned calls finish.
Unattached queues are unbounded. Limit admission at the transport.

## OpenRPC

Register the same typed descriptors used by the dispatcher. For example, given
a streaming descriptor named `scan` and a caller-owned output buffer:

```derp
var spec = OpenRpcBuilder.new();
defer (move spec).dispose();
try scan.describe(inout spec, RpcOperation { ..default });
try spec.emit_json(RpcInfo { title: "Catalog", version: "1", ..default }, inout data);
```

Import the builder, operation and metadata from `std.codec.schema`. A record
provides named parameters with required fields first, a fixed array supplies
positional parameters and `()` supplies none. Use `@json(tuple)` on a
record for positional parameters of different types. A plain `Option[T]`
is required and accepts null. Mark a trailing `Option[T]` with
`@json(optional)` to omit the slot for `None` and decode a present value as
`T`. Mark a final vector with `@json(rest)` for a variable number of items.
OpenRPC lists the fixed prefix and describes the tail in `additionalItems`.
An omitted slot cannot precede a supplied slot or a nonempty tail.

Use `std.codec.json.JsonRecord[T]` for arbitrary string keys and one
value codec. The schema describes values under `additionalProperties`.
The parameter list is empty because callers choose the keys. Entries keep
their input order and duplicate keys fail decoding and encoding.

An `@json(untagged)` enum at the RPC boundary tries its structured variants
in order. All-record alternatives use `by-name`, all-array alternatives use
`by-position`, and mixed ones use `either`. The complete schema lives in
`x-effect-params-schema` and the descriptor list stays empty. A scalar
payload or scalar alternative fails registration.

A string codec marked `@json(string)` describes its encoded string. A
checked type can use `@schema(check = true, json_schema = true)` and
`to_json_schema` to add wire constraints before component selection.
See the [integer response and chunk schemas](../tests/upstream_openrpc.derp).

Use `@rpc(identifier = "Entry", title = "Book")` for a shared component.
Recursive records can refer to themselves through a vector. Each type reserves
its component name before projecting children. If a distinct type requests
the same name, the builder tries `Entry_1`, `Entry_2` and so on. Repeated
uses of one type share its reserved name.

A type or field can specify `@rpc(reference = "https://example.com/string.json")`
for a schema described elsewhere. A local reference must address an already
registered component. The builder checks the target and translates tuple
paths such as `#/components/schemas/Pair/prefixItems/0` to Draft 7
`#/components/schemas/Pair/items/0`. References describe an existing wire
codec and do not install a runtime conversion. Descriptors
inherit titles, descriptions and explicit `@rpc(deprecated = false)` or
`true` from the referenced type. The stream extension describes items,
chunks, terminal failures, causes and control methods. An explicit outer
failure appears alongside stream failures in both the error and cause schemas.
Use `pipeline.describe(inout spec, op)` to include middleware failures before
binding a handler. A group can transfer ownership to a scoped transform
through `(move group).pipe`, including after handlers have been added.

The [tree group](../tests/rpc_contract.derp) uses
`@rpc(literals = "[404,410]") pub code: i32` and a single-variant message
enum. The RPC codec checks these literal sets on both reads and writes.
For a union of literal codes or messages, inference follows component
references and skips empty enums. A dynamic member prevents inference
for that field. A required literal message and absent code imply code zero. The first
message for each integer code wins. A middleware field marked
`@rpc(error = true)` contributes its wire error type to the group document.

Pass `RpcAnnotations` through `RpcOperation.group` and `.annotations`.
Method settings override the corresponding group settings, including an
explicit `deprecated: Some(false)`. An explicit error list, even an empty
one, replaces inferred errors. Use `RpcFault` for explicit error codes
and `RpcPairing` for example calls. Example values and error data are raw
JSON. Registration copies metadata and rolls back invalid examples and unresolved local references. See [openrpc_document](../tests/endpoints.derp)
for server variables, tags, external links and the complete registration.

## Concurrent decoded server

Use `RpcServer[S,N,R]` for decoded requests. Declare a route record
`R` with a public binding for each method. Each `RpcBinding[I,O,X,L,H]`
selects its own payload, success or chunk element, failure, middleware and
handler. Two methods with the same payload can return different owned
values and failures. The decoded, serialized and HTTP servers all use the
selected method's types through the final reply.

```derp
@view
struct Routes {
    pub run: RpcBinding[u32,u32,u32,RpcBase,Handler],
}

let routes = Routes { run: method.pipeline().handler::[Handler]() };
let options = RpcServerOptions { concurrency: Some(1usize),..default };
var server = try RpcServer::[Observer,12,Routes].new(move services,routes,options);
defer (move server).dispose();
let request = RpcRequestOptions::[Observer,u32] { ..default };
try server.write::[u32](peer,id,method.tag,config,value,Delivery.Call,request);
try server.eof(peer);
server.drain();
```

Construction takes ownership of the root service and copies the method
metadata. It rejects empty or duplicate tags and unary queue handlers
before installing services. Mark middleware with `@rpc(install = true)`
to run `M.install(inout services)` once per service key. The same marker
on a handler runs `H.install(inout services,tag)` once per binding. Both
return `Result[(),i32]`. Store acquired resources in the root. The server
disposes it on startup failure or after joining the last worker during
shutdown. Use `server.with_services::[A](visit)` to borrow it.

Each write consumes its input. Tag lookup selects the pipeline and
handler. A mismatched native type fails with `EINVAL`. An unknown tag
produces a request-local defect unless the request is a notification.
By default the innermost provider determines the service lent to the
handler. To select several services, declare a copyable record and mark
one field on the handler or middleware with `@rpc(requires = true)`.

```derp
struct Formula { pub base: u32,pub scale: u32,pub offset: u32 }
struct Calculate { @rpc(requires = true) pub needs: Formula }
```

Here `Calculate.run` borrows a `Formula`. The server resolves each public
field by name and type from the nearest enclosing provider or the root.
A provider with `@rpc(provides = true) pub scale: u32` calls
`next(scale,input,stop)`. Its contribution lives only inside that call.
The root can omit `scale`. A conflicting provider type is a compile error
even if the root has a matching field. Middleware with requirements and
no provided field calls `next(input,stop)`. Duplicate layers do not
contribute additional requirements. The [mixed methods test](../tests/rpc_serialized.derp)
installs two handlers, combines two providers with a root field and
streams owned strings while a numeric method runs concurrently.

To inspect middleware inputs, use `pipeline.requires_input::[T](name)`
or the same query on a registered `RpcMethod` through `group.access`.
Each distinct middleware removes the inputs it provides, then adds its
own requirements. A key matches both the field name and the service type.
The registered method includes group middleware added after binding.
This query covers middleware inputs only. Use `codec_requires` for codec
dependencies.

For one layer, `middleware_services::[T](index,name)` returns
`Some(RpcServiceUse { provides,requires })`. Both flags can be true when
a layer replaces a service that it also consumes. A missing key leaves
both flags false. An out-of-range index returns `None`.

Use `binding.fork()` to bypass the concurrency permit or
`binding.uninterruptible()` to ignore client interrupts during a handler.
Both return a new binding. On a mutable binding, `binding.wrap(options)`
updates the specified flags. Explicit false clears an earlier true.
Inspect `binding.execution.wrapper_id()`, change the implementation with
`binding.map::[OtherHandler]()` while keeping the flags, or use
`binding.unwrap()` to remove them. For per-request settings mark the
handler with `@rpc(execution = true)`. Before admission,
`H.execution(peer,id,input)` overrides the binding's specified defaults.

`request.on_request` receives the root, envelope, input, cancellation
signal and a scoped continuation. Call the continuation once to run
middleware, the handler, the immediate response write and scope cleanup
under the permit. Deferred observation starts after the wrapper returns.

For per-call construction mark the handler with `@rpc(prepare = true)`.
After middleware admits a call, `Handler.prepare(service,envelope,input,stop)`
returns a request object or an `RpcError`. The server calls `run` on that
object. A failed preparation rejects even a discarded request before any
acknowledgement. This applies to queue producers as well as direct handlers.

`Handler.run(service,envelope,input,stop,emit)` returns
`Result[RpcResult[O,X],RpcError[Y]]`. Here `X` is the declared method
error and `Y` is the exit type derived from the middleware stack. Without
additional errors they coincide. For example, a method failing with
`u32` and middleware failing with `bool` use `RpcAddedError[u32,bool]`
for immediate failures. The deferred result remains `RpcDeferred[O,u32]`.
A decoded test client requires a common exit schema across its routes.
See the [worker example](../tests/rpc_worker_link.derp).

The envelope exposes the peer through `client_id()`. Unary handlers
return `Value` or `Deferred`. Streams pass a nonempty owned
`LinearVec[O]` to `emit` and return `End`.

For a queue stream mark the handler with `@rpc(queue = true)`.
`H.run(service,envelope,input,stop)` returns
`Result[RpcQueue[O,Y,D,C],RpcError[Y]]`. Its `source` owns one
`Arc[AsyncQueue[O,Y,D,C]]`. The cause holds up to `C` reasons with
copyable failures `Y` and defects `D`. The worker waits for one item,
drains available items as a chunk and propagates completion or failure
through middleware. Cancellation releases the consumer reference.
Other queue owners can continue using the source.

The worker waits for `server.ack(peer,id)` after each visible chunk
unless `disable_client_acks` is set. Keep driving the control owner while
handlers need acknowledgements or cancellation.

The root service implements three callbacks. `send[linear O,linear X]`
borrows `(peer: u64,id: u64,event: RpcEvent[O,X])` and returns
`Result[(),WaitError]`. A discard acknowledgement uses `End`.
Events without a selected route use `RpcEvent[(),()]`. These include
unknown tags, interrupts for unknown IDs and `ClientEnd`, which uses
zero in the unused ID slot. `report[linear X]` borrows
`(peer: u64,id: u64,error: RpcError[X])` for handler and deferred failures
with no recipient. `close(peer,id,completion)` releases the handler
scope once the middleware finishes. Callbacks for different requests
may overlap. A non-cancellation error writing a chunk means the sink
has handled the failure. No further exit is sent even if middleware
recovers the error.

For a call with fatal defects enabled, a cause containing a defect and
no interruption produces a connection-wide `RpcEvent.Defect`. It carries
the first `RpcReason.Fail` if one exists, otherwise the first
`RpcReason.Die`. A cause containing an interruption stays on the request
and retains the original reason order.

`RpcDeferred[O,X].new()` creates a shared single-assignment result.
Return a clone and call `complete(Ok(value))` or `complete(Err(error))`
from its producer. The first completion wins. A losing completion
disposes its input. Returning the deferred releases the permit and
closes the handler scope. The request keeps its ID and slot while
waiting, with cancellation enabled even after a protected handler.
Cancelling one observer leaves the producer and other observers live.

Each accepted request has a joined worker. `N` bounds all live workers,
including permit waiters, deferred observers and forked handlers.
`concurrency` limits ordinary handlers across peers. A fork bypasses
the permit. Notifications run silently and discards acknowledge at
handler entry after admission, middleware and any preparation. Rejection before entry
can still fail a discard.

`interrupt(peer,id)` wakes permit waits, cooperative handler waits,
Ack waits and deferred observers. An unknown ID on an open peer gets
an interrupted exit. EOF keeps existing acknowledgements and interrupts
live, rejects new requests and emits `ClientEnd` after the last request.
Disconnect detaches and cancels that peer without scheduling an end
event. A fresh peer can reuse the ID. `drain()` joins without cancelling.
Disposal requests cancellation and joins before releasing the service.
Disconnect and shutdown wake cooperative waits even in protected
handlers. CPU work still needs to finish. See the
[server tests](../tests/rpc_server.derp) for the complete callbacks.

## Concurrent serialized server

Use `RpcServerReceiver` to connect a custom protocol to the same route
bindings and concurrent handlers. The root service implements `report`,
`close` and `dispose`. The protocol owns the driver that sends packets and
ends clients. Both the driver and the root must allow concurrent access.

```derp
let protocol = try RpcServerProtocol::[(),RpcServerReceiver[App,8,Routes,Driver],Driver,8].make(
    RpcProtocolOptions { supports_ack: true,..default },move driver,InitialMessage.empty())
    else |e| return Err(WaitError.System(e));
defer (move protocol).dispose();
let options = RpcServerOptions { concurrency: Some(2usize),..default };
try RpcServerReceiver::[App,8,Routes,Driver].layer(
    move app,routes,options,protocol,stop,|| {
        return serve_connections(protocol,stop);
    });
```

Keep the layer body open while the transport runs. In a receive loop,
pass each complete JSON record to `protocol.write((),move packet,stop)`.
Use `protocol.disconnect(peer)` on remote close. The layer replays buffered
records before calling the body. It consumes the disconnect queue itself.
Returning from the body detaches the receiver, interrupts outstanding
requests, joins workers and releases the root. The caller retains the
protocol. To serve until cancellation from another thread, use `make`
with the same arguments through `stop`. It returns `WaitError.Cancelled`
when that token is cancelled.

Request lookup checks the ID and tag, decodes the typed payload, then
validates headers. Method parse options override protocol defaults.
`env.id_json()` retains the wire ID. Numeric and string IDs are distinct.
The numeric ID passed to `execution`, `report` and `close` is local to the
receiver. Disconnecting invalidates buffered records and future sends for
that connection even when the same client number reconnects. A write
already admitted to the driver can still finish.

The protocol's `supports_ack` selects chunk backpressure. An EOF keeps
controls live until the last reply. A failed chunk write attempts a
request-local defect and stops the stream without waiting for an Ack.
An invalid ID yields a connection defect. Other invalid calls yield a
failed exit. Notifications stay silent. Set `options.on_invalid` to borrow
the issue and original document before the reply. The callback returns
`Result[(),i32]`. To modify the request for diagnostics, copy it first.
A callback failure reaches `options.on_invalid_defect(issue,code)` when
configured. It cannot change the reply or prevent later dispatch.

Payload diagnostics
include field and array paths, for example `["bytes"][1]`. Missing keys
and common scalar type mismatches have schema-specific messages. Native
range checks and custom schemas can supply different text.
Set `options.on_disconnect` to observe disconnections after requesting
cancellation. This hook runs on the disconnect reader, so keep it short.

Mark the root with `@rpc(on_request = true)` to provide
`app.on_request(env,input,stop,run)`. Call `run()` once. To record a server
span, use `@rpc(tracing = true)` and expose a public `tracer` field that
implements `Tracer`. Handlers can read `ActiveSpan.current()`. With
`supports_span_propagation`, an incoming trace provides the parent.
Set `binding.tracing(options)` before registration to choose tracing sides,
namespace, span prefix, attributes and parent propagation per method.
Changing execution flags preserves the trace settings. Server options
`disable_tracing` and `disable_span_propagation` override method settings.
The span ends when the request wrapper returns, before a deferred wait.
If response encoding fails, the server reports the defect once and sends
a failure exit. A failed JSON success identifies `["value"]`. A failed
chunk identifies the zero-based element index. No valid prefix of the
chunk is published. The server span retains up to 128 UTF-8 bytes of the
same diagnostic, even if the handler recovers from the failed emit.

The adapter uses unit packet context and a fixed live worker limit.
Each worker encodes replies with its selected method's codecs. Capable
drivers receive marked buffers with successes, chunks and typed failures.
See the [complete driver and both server
entry points](../tests/rpc_serialized.derp).

## Local dispatch

For a decoded client backed by a concurrent server, construct
`RpcTestClient::[S,N,R,O,X].make(move services,routes,options)`. The routes
can accept different copyable inputs. They share copyable success and
failure types `O` and `X`, so a borrowed server event can be delivered to an
independent queue. Call `client.exchange::[I,L,C,B,H](pipeline,client_services,
config,input,delivery,stop,visit)` with payload type `I`, middleware stack
`L`, client services `C`, local error `B` and header capacity `H`.
Client middleware runs before admission. Only request metadata uses an
envelope. The server receives the payload directly, and the visitor grants
credit after a whole chunk. Returning false interrupts that request. A
fatal defect reaches every pending call. Dispose the client to stop and
join the server. See [the decoded calls](../tests/rpc_runtime.derp) and
the [Effect comparison](../../../tests/effect/rpc_runtime.mjs).

Use `rpc.pipeline()` for a bare method or `rpc.middleware::[Stamp]()` to
install a layer. `local_call` runs the client layers, lends a metadata
envelope and the typed input to the server layers and returns the owned
answer. A local rejection skips the handler. A declared server failure
becomes a typed `RpcReason.Fail`.

```derp
let result = stack.local_call::[u32,u32,u32,i32,2](1u32,4u32,cfg,n,stop,
    |base,req,arg,signal| lookup(base,req,arg,signal));
```

`local_stream` takes a pull handler and a visitor. Return `Ok(Some(item))`
for one owned item or `Ok(None)` for the end. Each item lives through its
visit. Returning false stops the next pull. The server sees an interrupt
as the stack unwinds. The caller receives client cancellation even if a
layer recovers the interrupt.
Metadata includes the request ID, trace fields and edited headers. The
handler receives its typed payload directly. Calling `Rpc.payload` on this
envelope fails because it has no encoded payload.

The [local tests](../tests/rpc_local.derp) install a typed handler at the
call site. Use [socket tests](../tests/rpc_transport.derp) to exercise
routing, asynchronous acknowledgements and disconnects.

## RPC groups

A `RpcGroup[S,A]` owns an ordered registry of typed procedures. Choose a
service type `S` and an annotation type `A`. Pass services at dispatch. For
example, the [catalog test](../tests/rpc_contract.derp) registers a record, a pair
of booleans and an empty payload in one registry.

```derp
var group = RpcGroup::[CatalogService,CatalogNotes].new(notes);
defer (move group).dispose();
let plus = try catalog_add().annotate::[CatalogNotes](notes).bind_value::[CatalogService,AddService](inout group);
let both = try both_rpc().annotate::[CatalogNotes](notes).bind_value::[CatalogService,PairService](inout group);
try group.middleware::[CatalogGuard]();
try group.prefix("v1.");
```

Use `plus.call(group,services,config,id,input,stop)` for direct access.
The handle borrows the effective services and calls `AddService.call` with the live
annotations and request metadata. Direct calls skip middleware and payload
serialization. A merge or prefix preserves the handle. Replacing the method
or removing it makes the handle return `InvalidRoute`.

For a registry whose service type is `std.core.context.Context[K,V,N]`,
`register` reads a lexical service snapshot once before building the
handlers. It publishes the staged group together and returns the builder's
typed handles. An error discards the staged group and leaves existing
handles valid. A nested registration keeps its own capture.

```derp
let read = try group.register::[RpcHandler[Context[u32,u32,3],BindingNotes,u32,u32,u32]](
    || Registration.snapshot(), |inout batch|
        operation("Read",false).annotate::[BindingNotes](notes)
            .bind_value::[Context[u32,u32,3],Lookup](inout batch));
```

On direct calls the registration supplies overrides to the caller's context.
For HTTP, batch and socket requests the request services override the
registration before middleware runs. Both keep keys unique to either
context. A merge exceeding `N` fails before handler entry. The
[registration test](../tests/rpc_handlers.derp) uses an environment that
changes during construction and compares a later single registration.
Keep resources referenced by service handles alive through dispatch.

Use `group.provide_handler(tag, Some(move value))` to store a service
record with the method. Prefixing or merging the group preserves the
record. Replacing the method or clearing its override releases it.
A failed registration also disposes the supplied owner.

`(move group).handlers(move defaults)` owns the group and its default
services. Its `call` and `stream` methods resolve the same records as
HTTP `handle` and socket `respond`. Middleware sees the selected record
and can supply a replacement to the next handler.

For a stream, `bind_stream` uses `H.next`. Return `Ok(Some(item))` for one
item, `Ok(None)` to finish or `Err(error)` for a typed failure. The direct
`stream` visitor grants credit for each subsequent item. Use `bind` with
`H.handle` for transport producers that emit multiple values per chunk,
park an outstanding request or combine multiple failure reasons.

A declaration may attach middleware before or after `annotate`. For
example, `rpc.middleware::[Guard]().annotate::[Notes](notes)` binds the
guard to that method. The native group implementation uses `Guard.around_rpc`
and a standalone pipeline uses `Guard.server`. Binding installs the
declaration's layers in order before group-wide middleware.

Group middleware runs after payload validation. Each distinct middleware
type wraps the current methods once, with the last added type on the
outside. Two types that share a service key retain separate positions,
error codecs and requirements. See the [shared key comparison](../../../tests/effect/rpc_service_identity.mjs).
`around_rpc(services, notes, envelope, next)` can inspect headers, pass a
different service record to `next` or return an encoded rejection before
dispatch. Use a failure type that the method's client can decode. The
[catalog guard](../tests/rpc_contract.derp) rejects one method and passes
the others through. Adding or replacing a method starts with the layers
declared on the incoming method.

For one HTTP call the continuation covers the whole stream. Chunks go
out immediately. The terminal reply waits until the outer layer returns.
Inspect `reply.outcome()`, decode a success or failure with
`reply.decode_exit(rpc)`, and dispose the old reply when replacing it.
`RpcReply.from_exit(rpc, move exit)` consumes the replacement. Inner
rejections are failed replies to outer layers. A broken writer remains a
transport failure. Interleaved batches and socket replies enter the stack
on every step. Forward nonterminal replies unchanged.

`annotate` pairs a reusable descriptor with typed metadata. To override
individual fields, call `annotate_merge` with a patch and a function that
updates a private copy. The original remains available for another group.
The [catalog](../tests/rpc_contract.derp) changes the deprecation flag
and retains the offset used in the handler.

The handler type supplies `handle(services, notes, envelope, input, index,
stop, inout output)`. Registration specializes the input decoder and output
encoder. `A.describe(group, notes, visit)` supplies a borrowed `RpcOperation`
to the OpenRPC generator. `document` stages the whole registry in a fresh
builder. For JavaScript peers use integer ranges that fit the target schema.
The schema for a DerpL `u64` covers its full range. Effect's `Schema.Int`
caps positive values at 9,007,199,254,740,991.

`merge` consumes the source group and combines its annotations with the
destination through the supplied function. Replacing a tag keeps its
position. `omit` removes one entry and keeps the remaining order.
`annotate_methods` affects only current members. `access` borrows a method
by tag. Use `serve` for HTTP and `respond` in the socket dispatcher. The
registry performs a linear search by tag.

## Service-dependent RPC codecs

For a registered method bind a `RpcServiceCodec[H,Server,Client]` as
the handler. The RPC descriptor names the wire types. Each side declares
a `CodecServices[Handler,Request,Success,Failure]` record. The client
has no handler and uses `()` for that slot.

```derp
try rpc.middleware::[Policy]().annotate::[Notes](Notes {}).bind::[
    App,RpcServiceCodec[Compute,
        CodecServices[Handler,Read,Offset,Reason],
        CodecServices[(),Add,Subtract,Domain]]
](inout registry);
```

Each slot selects fields by name and type from the corresponding peer.
The server calls `H.decode_request` before middleware. HTTP lends the
decoded input to every demand, while a socket or interleaved batch
decodes per step. Only the handler sees service changes made by
`around_rpc`. The response encoders use the registration's captured
services, or the dispatch services when there is no capture. The
handler returns `Ok(Some(item))`, `Ok(None)` for the end of a stream,
or a typed failure. The selected encoder consumes each outgoing owner.

For a middleware error, declare the wire type and the services used to
convert it. The first parameter of `RpcErrorServices` is the domain
error accepted by the rejection callback.

```derp
struct Policy {
    @rpc(error = true) pub failure: Denied,
    @rpc(error_services = true) pub services: RpcErrorServices[u32,Denial,Guard],
}
```

This layer receives an extra `reject` callback after `next`. Returning
`Err(reject(42u32))` runs `Policy.encode_error` with `Denial`.
The corresponding `Policy.decode_error` receives `Guard` and a borrowed
`Denied` value. Give middleware errors distinct wire shapes. In an
untagged exit union the method error comes first. The client locates
each middleware decoder by the concrete wire type.

On a typed group client use
`method.call_codec::[Codec,Errors,Input,Value,Failure,Peer]` or
`method.stream_codec` with the same type arguments. Pass the client
service record, pool, config, domain input, stop token and failure
output. A stream also takes a visitor. `Codec` must match the registration.
`Errors` is the wire error union, or the method error alone when no
middleware declares a failure. The remaining arguments describe the domain
input, result or element, decoded error and client service record.
Client middleware runs before encoding and can reject locally. Each
whole Chunk must convert successfully before any element reaches the
visitor. A conversion failure returns `RpcError.Codec` and leaves
earlier chunks visible.

Use `method.codec_requires(RpcSide.Client,name)` or `RpcSide.Server`
on the registered method to query all declared codec dependencies.
`requires_service(name)` checks both sides. `stream_requires` selects
only the stream element and its error. `middleware_requires(index,side,name)`
checks one layer's error codec. Handler and client middleware inputs
are separate from these sets. See the [complete registration and
calls](../tests/rpc_services.derp).

For a single shared service value, `@rpc(codec = true)` on a registered
handler passes the whole value to its conversions. Standalone HTTP
methods use `serve_codec::[H,S,D]`, `call_codec` and `stream_codec`.
Middleware can supply an explicit record to `RpcMiddlewareError.reject_codec`.
The [single-service example](../tests/service_codecs.derp) also shows
how to decode composite causes with `RpcError.decode_with`.

## RPC middleware

`RpcService.of::[M]()` erases a middleware declaration. Inspect its
`info()`, optional `error()` type, `services::[T](name)` and
`codec_requires(side,name)`. Two declarations can share a lookup key
and still occupy separate positions in the stack.

For a policy shared by groups with different service records, use
`RpcGuard::[Notes].make::[Policy](run)` and `group.guard(guard)`.
The guard wraps the group's current methods once per declaration.
It receives a borrowed `RpcDefinition[Notes]`, the request envelope
and a continuation. The same guard can inspect different payloads by
recovering the corresponding descriptor and calling `payload`.
To supply a different handler environment use typed `around_rpc`.

A guard can reject before calling `next()`. On success, `next()` returns
an opaque, linear `RpcSuccess`. Forward the owner unchanged or dispose
it before replacing the result. A failed reply propagates through
`RpcMiddlewareError.Denied` and skips a success-only continuation.
The ordinary registered dispatch boundaries apply, including each
socket producer step. Direct handler access bypasses the stack.
See the [shared guard and two service records](../tests/rpc_service_identity.derp).

Compose typed handlers with `rpc.middleware::[Guard]().middleware::[Audit]()`.
Each service type occurs once. The last distinct service wraps earlier
ones on both sides. A server layer implements `M.server`. Mark a layer
`@rpc(required_for_client = true)` to require its client implementation,
or `@rpc(client = true)` to include an optional client layer in this
composition. Unmarked services run only on the server. Membership,
count and client requirements are available on the pipeline.

Set `@rpc(key = "Stamp")` to share a client binding between descriptors.
The default key is the middleware type name. Inspect the declaration with
`stack.middleware_at(index)` or `method.middleware_at(index)`. The client
key for this example is `Stamp/Client`.

Declare a failure with a field such as `@rpc(error = true) pub denied: bool`.
`stack.middleware_error::[bool](index)` and the registered method's
`middleware_error` return a codec only for the matching declaration and
type. A layer without a declared error has no codec.

For an automatically derived exit use
`stack.with_exit_schema::[Visitor,ResultType](visitor)`. Implement
`visit[linear I,linear O,linear X](self,rpc: Rpc[I,O,X]) -> ResultType`
on the visitor. The compiler specializes the error union for the stack
once. The method and stream errors come first. Each new middleware error
type adds one `RpcAddedError` in declaration order. Repeated types keep
their first position. The visitor can use
`rpc.protocol_ticket(Delivery.Call).decode_exit(doc,node,inout issues)`.
Stream completion requires a null success value. The original handler
and deferred result keep their own error types.

For a named exit union, give the exit an untagged enum with the original
error first. The compiler checks that
the remaining types come from middleware and all declared errors occur.
Use distinct wire shapes. A streaming method can carry
`RpcStreamError[Outer,Stream]` in the first variant.

```derp
@json(untagged = true)
enum AccessError { Method(u32), Denied(bool) }

let stack = member.middleware::[Deny]();
let exit = stack.exit_schema::[AccessError]().rpc;
let result = answer.decode_exit::[u32,u32,AccessError](exit);
```

`stack.layer_client::[C,E](acquire)` builds a client registry in
declaration order. The factory receives `RpcMiddlewareInfo`. Return
`Ok(Some(move service))` to bind a key or `Ok(None)` to skip it.
Repeated declarations share an installed binding. A factory error
releases earlier owners and returns `RpcClientError.Local`.

Pass a `RpcClientLayers[C]` to the client to select services by key. Each
`install::[Stamp](move config)` replaces the previous owner. Unbound layers
are skipped. The pipeline determines execution order. `remove::[Stamp]()`
transfers ownership back to the caller. Dispose the registry after use.

For `RpcClientLayers[Context[K,V,N]]`, install a snapshot per service.
`stack.client_in(layers,request,config,input,stop,send)` overlays the
request context on each selected snapshot, keeping unshadowed keys.
A merge exceeding capacity fails before sending. Overlays last for
one call and leave installed environments unchanged.

`stack.client` lends the service record, contract, input, cancellation
signal, editable headers and a continuation to each client layer.
Header names are case insensitive. The layer can set and remove fields
or return a typed `RpcClientError.Local` without sending. The terminal
continuation receives an updated client for a call, stream or exchange.
`RpcHeaders[N]` owns the edited bytes and limits the field count. The
original client remains reusable. `stack.call` and `stack.stream` run
this chain for HTTP.

`stack.server::[Root,Handler,Answer]` lends the root service to the outer
layer. To change the service type, declare one field such as
`@rpc(provides = true) pub tenant: Tenant` on the layer and pass a
`Tenant` to `next`. Other layers preserve the service type. The final
continuation borrows `Handler`. Local calls and unary `stack.respond`
use the same chain. Each layer owns the result returned by `next`.
It can forward it, replace a success, recover a failure, or return
`RpcError::[X].fail(move error)` or `RpcError::[X].interrupt(id)`.
Dispose displaced owners. See [nested services and exits](../tests/rpc_handlers.derp).

For scoped RPC metadata, create an owner with `RpcHeaders::[N].from(fields)`
and bind `with CurrentHeaders = owner;`. Keep the owner alive until workers
join. A worker can install its own `RpcHeaders::[N].inherit(patch)` without
changing the parent. Call `config.with_headers::[R,N](|client| ...)` to
apply the current headers and then `config.rpc_headers`. Pass the resulting
client to the whole middleware chain. Dispose each owner at scope exit.

Incoming `Envelope.header(name, inout buffer)`
joins repeated fields in arrival order with a comma and space.

Use `Rpc.serve_scoped` to acquire a service once per HTTP request. The
service lives across every emitted chunk. Its finalizer receives success,
failure, defect or a write/dispatch error. For duplex transports use
`RpcSocket.serve_scoped` with `RpcLimits`, an application-owned
`ServerClient[A]`, cancellation and four callbacks for invalid requests,
admission, dispatch and teardown. Each admission can update the client's
typed annotations. `Rpc.admit` checks the tag and decodes the payload. It
can reject a mismatched tag, return a typed denial or store the input
and service in a `RpcSession`.
`Rpc.resume` borrows that session on every step. The close callback takes
ownership on completion, interruption or disconnect. Call `release` to
dispose the decoded input and recover the service. A rejected discard gets
a failure. Notifications remain silent.

## RPC messages and errors

`rpc.serve_messages(req, envelope, inout writer, next)` gives the producer
a borrowed input, output offset, downstream cancellation and mutable
`RpcOutput[O, X]`. The same producer works in `rpc.respond` on sockets.
Output methods borrow their arguments and encode them synchronously. Pick
one kind of output per step.

| Producer operations | Encoded message |
| --- | --- |
| One or more `out.emit(value)` | A single Chunk containing the values in order |
| `out.succeed(value)` | Unary success |
| `out.finish()` | Stream success |
| Any sequence of `out.fail(error)`, `out.die(json)`, `out.interrupt(id)` | Failed Exit with all reasons in order |
| `out.defect(json)` | Connection-level Defect |
| `out.wait_ms(delay)` on TCP | Park the request until the deadline or interruption |

The offset counts previously emitted **values**. The client validates each
whole Chunk before delivering any of it to the visitor. A failure in a later
Chunk leaves earlier batches visible. `RpcError.Failure(reasons)` owns a
`LinearVec[RpcReason[X]]`. A `Fail` owns its typed value, `Die` owns the
serialized JSON defect, and `Interrupt` carries an `Option[f64]` fiber ID.
The JSON codec requires `fiberId`. Use `null` for an anonymous interruption
or a finite number for a named sender. Ordered causes preserve repeated
senders. In a local finalizer, `completion.interruption(by)` accepts a
local `Option[u64]` sender. A peer abort adds the `Completion.ClientAbort`
annotation with value `true` and one sender frame named `ClientAbort`.
Ordinary interruption has neither, and other completions return `None`.
`RpcError.Defect` contains JSON for a connection-wide failure. Dispose an
unconsumed error with `(move error).dispose()`. See `composite` and
`remote` in the tests for borrowed inspection. A transport error, invalid
schema, HTTP status or route failure has a separate case.

`RpcError.Protocol(reason)` carries a client protocol failure. Check
`reason.kind()` and use `reason.message(inout text)` for the diagnostic.
An empty or unfinished reply includes the original request in the cause.
Avoid logging `reason.encoded()` directly. It can contain headers and payloads.
Only newline-terminated records count as complete HTTP responses.

For a custom protocol that has already correlated an Exit, pass its inner
`exit` node to `ticket.decode_exit(doc, node, inout issues)`. The returned
result owns the success value or ordered failure reasons. `out.exit(result)`
borrows that result and encodes it with the destination method's codecs.
Dispose the owners afterwards. This path accepts stream completion, unary
success and failure causes, including the empty cause. It rejects chunks,
connection defects and local errors.

For manual propagation set `Client.trace_id`, `span_id` and `sampled`.
`Envelope` exposes those values, the request tag, header pairs, delivery
mode and the ID as a JSON literal.
