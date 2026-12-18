# RPC transports

## Pipe and binary protocols

For a child process use
`RpcSocket.stdio(16777216usize, 30000u64, RpcWire.Native, StdinEnd.Drain)`
with the same `serve_scoped` handlers as TCP. Reserve stdin and stdout until
disposal. Write diagnostics on stderr. Drain waits for pending handlers
after input closes. Use `StdinEnd.Interrupt` when the parent expects all
pending sessions to stop on EOF. A malformed record produces a defect.
Valid siblings of invalid JSON-RPC batch items still run.

The concurrent path uses `RpcSocketServer::[S,N,R].make(codec,idle_ms)`
with line framing. Inside `server.layer` call
`server.serve_stdio(StdinEnd.Drain,stop)` as the first connection. It
registers peer zero. EOF submits an RPC Eof and waits up to the idle
timeout for the last reply. `StdinEnd.Interrupt` stops pending sessions
on EOF while the writer drains frames it already accepted.
Keep stdout reserved for replies while the layer is active.

The cooperative JSON server and the concurrent JSON and binary servers
encode replies before admission to an eight-frame FIFO. One writer owns
the frame it is writing. If stdout stalls on the first frame, eight more
sends can complete. The tenth waits for space, cancellation or its deadline.
A send completes when the queue accepts the frame. Normal shutdown drains
accepted frames. A writer failure wakes the reader and blocked senders.
The server reports the error without replaying a potentially partial
write. Raw socket writes remain synchronous.
See the [blocked stdout test](../tests/rpc_stdio_window.derp) and
[Effect comparison](../../../tests/effect/rpc_stdio_window.mjs).

## SchemaBinary

Pair a method with `BinaryRpc::[I,O,X] { rpc: method,..default }` and a
[BinarySocket](../src/rpc_binary_socket.derp). Use `tcp`, `worker`, `stdio`,
`websocket` or `upgrade`. Each connection owns its cursor and parser.
Allow up to ten bytes beyond the frame limit for the WebSocket length prefix.

* A unary server calls `serve_unary`. Its callback borrows the request,
  including headers and trace fields, and the decoded input. It returns
  an owned success or error. The client calls `call` and disposes its reply.
* A server can keep a session table outside `serve_next`. Decode a request
  with `payload`, write a `chunk` and resume on Ack. Finish with `end`
  or `failure`.

### Serving concurrent binary requests

Use `RpcBinaryServer::[App,N,Routes].make(format,idle_ms)` with a
`RpcBinarySerialization` and the same route bindings and application
services used by `RpcSocketServer`. Dispose the server after its layer
returns. Inside `layer`, use `serve` for TCP, `worker` for a Unix stream,
`upgrade` for an HTTP WebSocket upgrade or `serve_stdio` for pipes.
Use a fresh server for standard streams.

A server selects one payload mode. Set the same mode on every client
method. The receiver decodes the envelope, passes its routing metadata
to the shared dispatcher and decodes the payload bytes with the selected
method. Application data stays binary. The frame limit applies separately
to each message. A malformed envelope closes the transport. A malformed
method payload fails that call and leaves the next frame readable.

`RpcServerOptions.concurrency` controls admission across connections.
A stream waiting for credit holds its worker. Other admitted calls can
still publish. Each stream sends at most one chunk before waiting for
its Ack. Interrupt stops an unfinished stream and returns an interrupt
Exit. The server releases the wire ID when it writes the terminal reply.
The old worker can finish cleanup while a replacement uses that ID with
its own credit and cancellation state. Cleanup still counts against
the worker limit. Disconnect interrupts the peer's remaining workers,
including those waiting for credit.

A wire Eof stops admission and permits outstanding Ack
and Interrupt frames. With `StdinEnd.Drain`, submit all required credit
before closing the input pipe. The idle timeout bounds the drain wait.

See the [server bindings](../tests/rpc_binary_server.derp) and the
[live Effect exchange](../../../tests/effect/rpc_binary_workers.mjs).

### Concurrent binary calls

Use `start` for each call and `receive` with the same method and delivery
mode in any order. A single reader drives all calls. While `receive` or
`call` waits, the socket saves other replies by request ID. Each stream
can hold one unacknowledged chunk and a following terminal reply. The
consumer borrows the chunk. Return true to continue or false to interrupt.
A buffered terminal suppresses further Ack and Interrupt messages.
A connection defect reaches every call that still lacks a terminal reply.
After the reader detects a disconnect or truncated frame, drain any held
chunk without sending credit. The next receive reports the connection
failure. A terminal reply already read before the failure remains available.

Set `BinaryRpc.request_id` for overlapping calls to the same method.
The default is the decimal text of `rpc.id`. Text and finite numeric IDs
are distinct. Starting a duplicate pending ID fails before writing.
Cancellation releases the payload and removes the call from `pending()`.
When the socket sends Interrupt, it reserves only the ID until its reader
sees the matching Exit. Late chunks are ignored. Reusing the ID before
that Exit returns `Wire(Invalid)` without sending a request. Another call
can drive the reader, or use raw `read` with no typed calls pending.
Choose a fresh ID if the peer never sends an Exit. In that case the
reservation lasts until socket disposal. The wire format cannot distinguish
a reply sent after Exit from a reply to a replacement with the same ID.

Notifications reserve no slot. Discarded calls wait for a terminal reply.
Use raw `send` and `read` for a custom protocol when no typed calls are
pending. A raw read during a typed call returns `Wire(Invalid)`.

Use `socket.scoped(|inout client| { ... })` to release calls started
inside the callback on success or error. Outer calls survive. Explicit
`cancel(id)`, cancellation while receiving, and socket disposal also
release held bytes and interrupt unfinished calls. Disposal sends controls
on a best-effort basis. `pending()` includes completed but unread replies.
See the [interleaved client](../tests/binary_socket.derp) and its
[Effect comparison](../../../tests/effect/rpc_binary_routing.mjs).

### Payloads

The [value codec](../../../std/protocol/schema_binary.derp) maps unannotated
integers to safe `Schema.Int` values, floats to `Schema.Number`, `StrBuf` to
UTF-8 strings and unit to void. Records use field names or JSON renames.
Use `@binary(id = 1)` for a fixed field ID, `Option` for an optional key
and `@json(tuple)` for positional fields. Record chunks share shapes and
string references within a chunk. `RpcValue` uses its encoded type on the wire.

For custom schemas, [BinaryParser](../../../std/protocol/rpc_binary.derp)
exposes all nine envelope kinds. Consume borrowed fields inside `pull` or
return an owned result from `pull_map`. Call `finish` at EOF. The standard
method codec uses the default Effect 4.2.1 payload settings. To exchange
fingerprinted payloads, select `fingerprint_payloads: true` on both
`BinaryRpc` methods or on both standalone [protocol codecs](rpc.md). See [binary payload shapes](rpc.md#binary-payload-shapes)
for tagged and untagged unions, recursive vectors and `@binary(fixed)` fields.

## RPC over WebSocket

Use `RpcSocketServer::[S,N,R].websocket(path,codec,idle_ms)` for concurrent
handlers. Install the receiver with `server.layer` and route matching GET
requests to `server.handle`. The upgrade headers precede the request's RPC
headers. Each upgraded peer owns a parser and independent stream credits.
The maximum message size is the smaller of the wire and buffer limits.
A JSON WebSocket server closes with code 1009 and a size diagnostic when
a single message or an accumulated NDJSON record exceeds the limit. The
server stops before dispatching any subsequent request on that connection.
Set a finite limit because the upgrade allocates its receive scratch space
up front. The [mounted example](../tests/rpc_runtime.derp) uses 8192 bytes.

Use `RpcSocket.upgrade(req, inout writer, 8192usize, 3000u64, RpcWire.Native, Framing.Whole)`
inside an HTTP route. The socket takes over the transport after the switching
response. `WebSocketPeer` handles fragmented messages and interleaved controls.
For a client, pass the result of `HttpPool.open_websocket` to
`RpcSocket.websocket` with the same four settings. Dispose the socket on exit.
Choose `Framing.Whole` for one complete JSON document per WebSocket message
or `Framing.Lines` for newline records, which may span multiple messages.
Both use `std.protocol.json_rpc.Framing`. See [the complete client and server](../tests/rpc_transport.derp)
and [the Effect client](../../../tests/effect/rpc_websocket.mjs).

## Duplex RPC over TCP

`RpcSocket.new(move stream, frame_limit, idle_ms, wire)` takes ownership of an
already connected `TcpStream`. The limit applies to one NDJSON record
excluding the line feed. Dispose the socket on every exit. The transport is
plain TCP and assumes a trusted network or an external secure tunnel.

Set `wire` to `RpcWire.Native` for native messages or `RpcWire.JsonRpc`
for JSON-RPC 2.0 with Effect control methods. The latter preserves trace
fields, headers, typed causes, notifications and stream acknowledgements.
A batch counts only requests that require a reply. Its terminal responses
share one line in completion order. Individual chunks are sent immediately.

Use `RpcWire.StrictJsonRpc` for unary peers without Effect extensions.
Discard and notification calls omit the ID. A strict error preserves the
first typed failure with an integer code and string message and its optional
data. Other causes become an internal error. Ping and streaming invocations
fail locally with `Configure`. Finishing half-closes the TCP write side.
Malformed JSON and invalid packets produce codes -32700 and -32600.

For custom transports, create a parser with
`std.protocol.json_rpc.Serialization.parser()` or bind a
[serialization service](rpc.md#serialization-services). A parser owns
the incomplete frame and outstanding batches for one connection.
`decode(data,visit)` takes bytes. `decode_text(text,visit)` takes decoded
text. Both stage one read before visiting messages. Whole native JSON
arrays yield individual messages. A native NDJSON array stays one item.
Use `pull` to take ownership one item at a time. Advance the input cursor
until Pending before replacing the input.

By default, JSON-RPC ignores non-object entries and translates objects
even when they lack method, result and error fields. With
`decode_reporting(data,report,visit)` or `decode_text_reporting`, malformed
lines are reported first, followed by invalid JSON-RPC entries. An empty
batch reports one error. Valid siblings still reach the visitor. A broken
whole document always fails the read. Without reporting, malformed lines
clear the decoder and abort the read.

A batch waits for one Exit per request with an ID. A repeated ID routes
to the latest batch, leaving the superseded batch unable to complete.
Numeric IDs compare by binary64 value and stay distinct from strings.
Explicit `InvalidItems.Reject` and `InvalidItems.Report` both reject
duplicate batch IDs. Reject fails admission on invalid entries and Report
retains valid siblings. Set `control_messages: false` to receive reserved
method names as ordinary requests. Only strict mode suppresses control
and stream output. `encode` handles individual responses and arrays.
Completed JSON-RPC batches occupy one line each. The method returns
false if every result is pending or suppressed.

Byte input strips an initial UTF-8 BOM and replaces malformed sequences.
A string keeps its BOM and can arrive while a byte scalar is incomplete.
`max_buffer_size` defaults to 16 MiB in UTF-16 code units, including
the CR before LF. `max_wire_bytes` bounds raw record bytes independently.
Use `usize.MAX` to remove either limit. Overflow discards that read and
resets the decoder. Previously admitted batches remain active.
`JsonRpcOptions` separately bounds pending entries and response bytes.
The JSON DOM retains its own nesting and numeric limits.

### Concurrent TCP server

Create `RpcSocketServer::[Services, N, Routes].make(serialization, idle_ms)`
with line framing and a positive idle timeout. It accepts native NDJSON and
line-framed JSON-RPC. Use `server.layer(move services, routes, options,
stop, body)` to run a bounded concurrent receiver. Within the body, give
each connection worker a connected TCP stream and call
`server.serve(move stream, stop)`. The caller owns the listener and joins
the workers before leaving the body.

Each connection gets its own client ID and parser. Use
`server.protocol.client_ids()` and `server.protocol.request` to address a
peer. Different peers may reuse a request ID. A blocked handler or stream
waiting for Ack leaves the reader free to process an Interrupt. An RPC Eof
drains admitted work before closing the connection. A transport disconnect
removes the peer and interrupts its remaining work. The layer delivers
queued disconnect callbacks and joins handlers before disposing services.
See the [two-peer example](../tests/rpc_connected.derp).

### Cooperative server

Call `socket.serve(capacity, stop, dispatch, close)`. Dispatch
by request tag, then return `rpc.respond(request, offset, downstream, next)`.
A reactor loop multiplexes a bounded number of requests on the connection.
The original envelope stays alive and the producer borrows a decoded payload
for each step. The close callback runs once per admitted request with
`Success`, `Failure`, `ClientAbort`, `Interrupted` or `Disconnected`. Only
a peer Interrupt supplies a `ClientAbort` frame via `why.interruptor()`.
Timeout and transport shutdown leave the interruptor absent. Keep per-request
resources in the dispatcher and release them there.

For scoped dispatch, `capacity` bounds all admitted sessions.
`concurrency` separately limits started handlers. Waiting calls start in
admission order. A handler wrapped with `RpcExecution { fork: Some(true),
..default }` bypasses the concurrency limit. `uninterruptible: Some(true)`
ignores client interrupts. Explicit flags override earlier settings. The
`map` method moves accepted services through a transformation and preserves
the flags. Disconnect and shutdown still release resources.

By default a stream waits after every Chunk until a matching Ack. Set
`disable_client_acks` for peers that cannot acknowledge chunks. Waiting streams,
including producers parked with `wait_ms`, leave other requests runnable.
An Interrupt removes the named call and sends its interrupted Exit.
A missing Ack times out that stream. Eof stops admission and drains
active calls, including any outstanding Acks. Ping receives Pong.
A new ordinary request at capacity receives a failed Exit. Duplicate
active IDs terminate the connection. The invalid-request hook receives the
client ID, an error classification and message, and the original JSON document.
Bad IDs produce connection defects. Unknown methods, invalid payloads and
malformed headers produce request failures. Invalid notifications are silent. Handlers are
synchronous. Use short steps and park idle producers. A running callback
or a blocked socket write delays control processing on this connection.

`rpc.exchange(inout socket, client, input, delivery, stop, visit)` makes
one client call at a time. Only RPC headers and trace fields are used from
`Client`. The connected socket supplies the destination, limits and timeout.
Use `Delivery.Call` for an owned unary result or borrowed stream values.
The operation selects the response shape. The client acknowledges a batch once the visitor accepts
every item. Returning false sends an Interrupt and retires the socket
to avoid accepting late responses. A `Notification` runs without a reply.
A `Discard` receives one null success after the first handler step and
suppresses later output. `socket.ping(stop)` checks an idle connection.

Use `socket.finish(stop)` to send Eof. Use `BinarySocket` for SchemaBinary.
Server-initiated calls remain outside this transport.

Typed socket calls report a failed Request or Ack write through
`RpcError.Protocol` with `RpcFailureKind.SocketWriteError`. The encoded
`RpcClientError` carries the write diagnostic and its numeric Linux errno
as a nested cause. For example, closing the local write half gives
`write EPIPE` with errno 32. The reader can still be open. The client
retires the failed connection because a prefix may have reached the peer.
Cancellation, encoding errors and size limits retain their own errors.
See the [TCP write tests](../tests/rpc_socket_io.derp).

## Concurrent calls

`RpcClient.new(move socket, capacity)` owns the connection. Start each
operation with `rpc.start(inout client, config, input, delivery, stop)`.
The returned ticket retains only the response contract and a fresh ID.
The input can be released after encoding. A notification has no pending
reply. In strict JSON-RPC the same applies to a discarded call.

* `ticket.pull(inout client, stop, visit)` reads until that ticket has
  a batch, an owned unary result, an end or an error. It buffers replies
  to other calls. Use `client.pump(stop)` to wait for the next response ID
  and `ticket.ready(client)` to check a buffered reply without blocking.
* A stream holds at most one batch and one terminal response. The whole
  batch must decode before the first visit. Accepting every item sends
  Ack unless the stream has already ended. A rejected item or local
  cancellation removes the ticket and interrupts just that stream.
* `ticket.cancel(inout client)` is idempotent. Late responses are ignored.
  `client.protocol_error(ids, move reason)` consumes one `RpcProtocolError`
  and returns the number of newly failed calls. Pass `None` to reach all
  unresolved calls. Received exits and buffered chunks retain precedence.
* Consume or cancel every pending ticket before `client.finish(stop)`.
  Dispose the client on every path. Dropping the connection releases
  unread documents and never resends work.

`RpcClient.open` takes a scoped socket factory and connection options.
The retry policy returns a delay in milliseconds for an acquisition
failure, starting at attempt zero. Returning None stops retries.
Connection observers see each disconnect, including a failed acquisition.
While a reader waits, a quiet connection sends Ping every five seconds by
default. Strict JSON-RPC disables probes. An earlier socket idle deadline
takes precedence. A frame clears the pending probe. Silence after a probe
produces PingTimeout before Disconnected. There is no background reader
in this mode.

`RpcClient.background` drives the socket independently of the caller.
The first tick after a frame sends a probe even when the timer resumes
late. A later tick can time out only while a probe is outstanding and the
time since the last frame exceeds the configured timeout. A Pong or any
other decoded frame clears the pending probe, including a frame read
while the writer waits for space. The [late tick comparison](../../../tests/effect/rpc_socket_io.mjs)
keeps a twelve-second unary call alive across two delayed default ticks.

See the [concurrent client](../tests/rpc_transport.derp) and the
[Effect protocol comparison](../../../tests/effect/rpc_client.mjs).
