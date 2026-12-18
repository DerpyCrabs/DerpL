# Durable queues

[Durable workflows](../README.md)

## Separate queue store and execution driver

Use `let schema = queue.payload_schema::[W]();` to keep the executable
payload schema separately. It carries the queue's copy of the key strategy.
Call `schema.make(fields)` to construct a payload, `schema.encode(client,payload)`
to produce the wire value and `schema.decode(worker,wire)` to read it.
The producer and worker can supply different service types. Use
`schema.encoded().validate(bytes)` to check the wire type alone. Decoding
can still reject a structurally valid value under the worker's policy.
The stored producer and consumer use this same schema.

The [automatic replay test](../tests/automatic.derp) uses an in-memory queue
with a SQLite execution journal. Bind `PersistedQueueStore`, `ExecutionDriver`,
`Clock`, `Tracer` and `ActiveSpan` in the producer. Call
`queue.process_stored::[Fields,W,D,C,H,N](ctx,fields,schema,client)`.
The key strategy builds a payload of type `P` with `make(fields)` before
hashing its business key and the execution ID. Its
`encode_payload(client,payload)` produces the JSON wire value `W`.
The process span records the job ID and supplies the parent for the worker.

Every replay offers the same job ID, then reads the reply through the
driver. A transient offer failure retries the same bytes under `offer_retry`.
The default starts at 500 ms and multiplies by 1.5 up to one minute.
Keep the deduplication record throughout the replay window. Propagate
`StepStatus.Waiting` when the reply is missing. On completion the client
service `C` decodes the reply with `ExitSchema[V,F,H,C]`.

Build a `DurableWorker[P,W,V,F,D,C,H,R,N]` with the same schema, the
consumer codec service `H` and a handler. The taking thread runs the
store's periodic watch while a scoped worker parses the message, validates
its token and calls `decode_payload(codec,wire)`. The key and codec services
must be `Sync` and the payload must be `Send + Sync`. The decoder joins
before settlement. A blocking codec must return even after cancellation.
A late result releases both the payload and the decoded token.

After decoding, the taker recomputes the job ID, opens the consumer span
and synchronously renews the original reservation immediately before
starting the handler. It checks cancellation and the deadline before and
after renewal. If either check or renewal fails, the worker returns
`QueueExit.Interrupted` to the store, skips the handler and publishes no
reply. Only the current owner can refund an attempt.

The handler receives borrowed services `R`, the typed payload and a
cancellation token. It runs with a clock and the consumer span as its active
span. The span inherits the producer's trace and covers publication of the
full `Exit[V,F,D,N]`, including a domain failure or explicit interruption.

* `worker.work_stored(queue,options,stop,services,tracer)` takes one item
  under `TakeOptions`. Bind the store, driver and clock. The store watches
  the lease during decoding and again while the handler runs. The periodic
  watch stops before reply encoding and publication.
* `worker.run_stored(queue,options,stop,services,tracer)` continues until
  cancellation, a deadline or a fatal store error. A failed reply encoding
  or publication schedules redelivery after one second, doubling up to five
  minutes, with a terminal failure at the queue's attempt limit. The loop
  continues after settlement. The single-delivery method returns the error.
* `worker.with_workers(queue,options,concurrency,store,driver,tracer,services,program)`
  borrows shared services and starts a positive number of consumers.
  Bind the journal database and pass `WorkerOptions` for its source and poll
  interval. Each consumer opens its own journal session. The program gets
  a stop token. Scope exit cancels and joins all consumers before returning.

A cancelled handler refunds the reservation. Publication precedes
acknowledgement and the two operations may commit separately. Make external
effects safe to repeat after a crash. A repeated delivery cannot replace
a completed deferred.

Run `node tests/effect/workflow_stored_dispatch.mjs target/effect-reference/node_modules`
to compare [the stored worker](../tests/stored_dispatch.derp) under Miri
with Effect 4.2.1 on a disposable PostgreSQL server. The test backdates a
claim during decoding and waits for a second Effect worker to complete
the job. Effect still invokes the first handler and retains the peer's
reply. DerpL reports `LostLease` before invoking that handler. A separate
delivery cancels during span setup and then times out during decoding.
Both attempts are refunded. On redelivery, an Effect peer polls while
PostgreSQL records periodic updates for the same UUID across a full lease
inside the decoder. DerpL replies once on attempt one. Renewal cannot
prevent loss of ownership after dispatch.

## Typed SQL queues

Call both `workflow.install()` and `persistence.install_queue()` in the same
database. A `DurableQueue[P,V,F,K]` lets a workflow wait for independent workers
to produce a success of type `V` or a domain failure of type `F`. The [queue
recovery test](../tests/queues.derp) runs a reservation workflow with compensation.

Choose a stable name and a copyable payload key strategy `K`. Use the same
strategy on producers and workers. It borrows the payload and appends the
business key to an initially empty buffer. In a queue for one operation
per workflow run the key can be constant. An error prevents callback
registration and enqueue. For example, an account operation can use

```derp
struct AccountKey {}
impl AccountKey {
    pub fn idempotency_key(self, account: i64, inout key: StrBuf)
        -> Result[(),SqlError] can(Alloc) {
        key.append("account:");
        key.write_i64(account);
        return Ok(());
    }
}

let queue = DurableQueue::[i64,i64,i32,AccountKey] {
    name: "reserve", key: AccountKey {}, ..default
};
```

* Optionally set `max_attempts` (default 10). In the workflow call
  `queue.process(ctx, move payload, parent)` with an optional `SpanId`.
  The method takes ownership of the JSON value, including during replay.
  Return `Decision.Suspend` on `StepStatus.Waiting`. On `Ready(outcome)`,
  consume the result or call `(move outcome).dispose()`.
* The SQL queue name returned by `queue.queue_name()` is `DurableQueue/<name>`.
  The job ID is the Effect activity hash of the execution ID and
  `DurableQueue/<name>/<key>`. The envelope carries the durable deferred token,
  payload, trace ID, span ID and sampling decision. Without a parent the IDs
  are empty and sampling is off. Reserve the corresponding deferred name
  `DurableQueue/<name>/<job-id>` for this queue. The token is an address.
  Restrict write access to the queue and journal.
* `queue.describe()` returns an owned definition with the name and JSON
  schemas for payload, success and error. `queue.job_id(run, payload)`
  produces the id for status checks or dead-letter recovery. Supply an
  execution ID, not a workflow business key. `queue.callback_name(run,
  payload)` returns the full name for a `DurableDeferred[V,F]`. It can
  be resolved before submission. A matching first replay reads the stored
  result directly. Workers recompute the job id from the token's execution
  ID and the received payload before any handler runs. A mismatched key
  goes to the dead-letter queue. This check cannot distinguish different
  payloads that deliberately share the same business key.
* Within one execution the first offer for a key wins. Replaying a pending
  offer is safe. Callback registration precedes enqueue, so a response racing
  suspension latches a wake. Completed callbacks survive queue pruning.
  Keep their journal entries for the lifetime of the workflow.
* `offer_retry` controls retries of the idempotent enqueue transaction on
  serialization failure, deadlock, lock timeout or statement timeout.
  Managed workflows default to a 500 ms delay multiplied by 1.5, capped at
  one minute. Manual ticks use caller-supplied wall time and return on the
  first error by default. Supply `Some(Schedule::[3].spaced(1000000).take(1))`
  for one retry after 1 ms in either mode. Attempts reuse the payload, job ID
  and deferred token. They check cancellation, deadline and execution
  ownership before retrying. An exhausted policy returns the original SQL
  error. Broken sessions use the outer worker recovery policy. This policy
  is separate from the worker's delivery attempt budget.
* Bind `Database` and `Clock` outside the workflow. Call
  `queue.work_one::[E](options, stop, retry_ms, handler)` for one delivery or
  `queue.run_worker::[E](config, stop, handler)` for a pool. Use
  `persistence.Consumers { take: options, concurrency: 4, ..default }`
  to handle up to four deliveries using one SQL connection. `TakeOptions`
  supplies the lease, poll interval and absolute deadline. An optional
  `config.limit` counts handler calls, including retries. The default is
  unlimited. Each completed slot can be reused while other handlers run.
  The scoped handler borrows `Delivery[QueueMessage[P]]` on a worker thread.
  Use `job.item.payload`, `job.item.parent()` and the cancellation argument.
  Use `job.id` to deduplicate external side effects. The main thread renews
  the lease during decoding and again while the handler runs. The periodic
  watch stops before reply encoding and publication. A dead worker can cause redelivery.
* Return `Ok(Outcome.Success(value))` or `Ok(Outcome.Failure(error))` to
  publish a terminal answer. Publication, wake and acknowledgment commit
  together. Loss of the delivery lease rolls them back. A handler `Err(e)`
  schedules a retry or moves the job to the dead-letter state. The loop
  continues after a successful retry settlement and returns storage, lease or
  wait errors to its caller. An interrupted worker releases the delivery and
  refunds its attempt. To resume a waiting workflow, call
  `persistence.requeue_dead` and configure the recovery workers with a
  `max_attempts` that covers the attempts already charged plus the extra
  attempts. Requeueing updates the row and preserves the attempt count.
  Each worker applies its own limit when claiming the job. For example,
  after two failures, use a limit of four for two more attempts in both
  `run_worker` and `work_one`.

### Producer and worker spans

Bind `Tracer`, `ActiveSpan` and `Clock` to call
`queue.process_traced::[D,N](ctx,move payload)`. It returns the same full
exit as `process_exit`. The producer emits a `DurableQueue/<name>/process`
span with the job ID in the `id` attribute. The retry loop reuses its trace,
span and sampling flags. A stored reply creates no new offer span.

A consumer handler may use `queue.trace_worker::[T](job,|span| ...)` to
run its body with a `DurableQueue/<name>/worker` span as the current span.
A worker thread needs its own `SpanContext`. A thread-safe exporter can be
shared. A job without an upstream span starts a new trace. The previous
thread context is restored on return. The callback reports
`Result[T,SqlError]` for the transport operation. A terminal domain error
inside a delivered exit is a successful transport result. The span covers
the handler and ends before the SQL acknowledgment transaction.
See `run_durable_workers` in [the queue tests](../tests/queues.derp)
for a concurrent example with cancellation and redelivery.

### Full exits and scoped workers

For a queue whose replies can contain defects, interrupts or several reasons,
pair `queue.process_exit::[D,N](ctx,move payload,parent)` with
`queue.run_exit_worker::[D,N,E](config,stop,handler)`. The first call
returns `StepStatus[std.core.cause.Exit[V,F,D,N]]`. A handler returns
that exit inside `Ok`, or a transport error `E` inside `Err`. Explicit
interrupt reasons are data and complete the deferred. Cancelling the worker
refunds unsettled deliveries and publishes no replies for them. The worker
pool requires sendable, shareable payloads and replies. The cause holds at
most `N` ordered reasons with copyable errors and defects. Use a distinct
queue name for each response codec, including during upgrades.

`queue.with_workers::[D,N,E,A](config,handler,program)` runs a full-exit
pool beside a scoped program. Leave `config.limit` unset. The program
receives a cancellation view and returns `Result[A,ProcessError[E]]`.
Its return stops the pool. A worker infrastructure error wakes the program.
Both sides join before the scope returns. The coordinator keeps the SQL
client. Use a separate connection for database work in the program.
The [pool tests](../tests/queues.derp) cover shutdown with active deliveries,
attempt refunds, recovery, typed exits and replay after deleting the jobs.

The caller supplies the business key and span context. Unhandled storage
failures propagate to the caller for supervision. Driver calls are
synchronous. Handlers should observe their cancellation token during I/O.

Durable queue worker errors must be JSON encodable. Use
`persistence.last_failure::[E](queue_name, id)` to read a handler error or
permanent rejection, including invalid callback addresses. Expired ownership
prevents diagnostic writes under the same lease rules as acknowledgement.
