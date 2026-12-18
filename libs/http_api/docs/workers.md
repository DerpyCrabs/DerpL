# RPC workers

Use a worker pool to keep handlers on dedicated threads while retaining
the typed RPC contracts and acknowledgement rules of the duplex client.
The [working example](../tests/rpc_worker.derp) includes a streamed call,
a discarded call and a typed failure.

## Startup

Bind a `RpcWorkerLayer` with `with CurrentRpcWorkers = layer`. A call to
`RpcWorkers.make(options)` captures that layer for subsequent growth. Use
equal minimum and maximum sizes for a fixed pool. An elastic pool warms
at least one worker at startup, even with a minimum of zero.

The optional initializer runs once per launch. It receives the worker ID
and returns an owned `InitialMessage`. Use `InitialMessage.make::[Config](cfg)`
to encode a typed value. The runner reads it with
`runner.initial.read::[Config]()`. An absent initializer gives `Ok(None)`.
A present unit value gives `Ok(Some(()))`. Decode failures return a schema
error. Use `initial.require::[Config]()` for a mandatory value. Its errors
distinguish `InitialMessageError.Missing` from `Codec(error)`.
`RpcInitialLayer::[C,T] { context,build }` owns the provider context.
Each `initialize(id)` builds a fresh value and encodes it before releasing
that value. Dispose the provider after the last initialization.

Mark a record field with `@rpc(transfer = true)` for a byte array,
`Vec[u8]`, `StrBuf` or an optional buffer. Encoding snapshots marked fields
in declaration order. The original owner keeps its bytes. The message
owns the independent buffers and disposes any unclaimed entries.
Additional buffers can be moved into `message.transfers` explicitly.
The [packet example](../tests/rpc_runtime.derp) checks startup data,
request and reply buffers. Transfer collection follows the declared
record fields and skips custom `RpcValue` conversions.

The layer's `run` callback borrows a runner. Decode startup data before
calling `runner.socket.serve` or `serve_scoped`. Each worker has a private
Unix socket pair. The initial data moves through thread ownership, while
RPC frames use the native JSON codec. A private socket pair carries no
side buffers on individual RPC calls.
For packet drivers with `supports_transferables`, including `RpcWorkerLink`,
typed requests, successes, chunks and typed failures carry the buffer list
beside their JSON. Each recipient of a broadcast gets its own copy.
Browser handles are unsupported.

## Admission and shutdown

Call `rpc.start_worker(inout pool, config, input, delivery, stop)`. The
returned ticket remembers the worker ID across pool growth and retirement.
Use `ticket.pull` for batches and exits and `ticket.cancel` to interrupt
a single request. A discarded call still needs a pull to observe its
completion. The handler receives an ordinary request. The client releases
the final value internally.

Admission chooses a least-loaded worker and can grow the pool at the
configured target utilization. At saturation the caller drives pending
replies until an exit frees a permit, cancellation fires or
`config.timeout_ms` expires. A timeout of zero reports capacity immediately.
Only consuming a chunk acknowledges it. Take or cancel every pending
ticket to reclaim its buffered response.

A sweep on admission retires idle workers above the minimum. Call
`pool.sweep(now)` to run the same policy during idle periods. After a connection failure, the next admission restarts that worker with
the same ID and fresh initial data. Outstanding tickets retain buffered
results or the connection failure. The pool never resubmits lost calls.
An initialization failure leaves the worker eligible for a later retry.

Pulling a ticket also polls sibling workers. A decoded `Defect` fails
unresolved tickets across the pool and interrupts parked handlers. An
ordinary connection loss affects only that worker. Already delivered
exits keep their results. See [the recovery cases](../tests/rpc_recovery.derp).

Dispose the pool to close the connections and join the workers. Handlers
must cooperate with downstream cancellation to bound shutdown latency.
