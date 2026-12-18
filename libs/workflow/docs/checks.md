# Checks

[Durable workflows](../README.md)

* `node libs/workflow/tests/race_restart.mjs target/effect-reference/node_modules`
  compares [race recovery](../tests/race_restart.derp) on a private PostgreSQL
  server. After both race exits commit, the test stops the Effect 4.2.1
  runner and clears only the losing activity's reply through MessageStorage.
  The next runner answers the redelivery with `Suspended`. DerpL leaves
  the losing step unclaimed at attempt one and reopens the workflow with
  an empty catalog. Both replay the two winners, park, then replay on
  graceful interruption without starting fresh work. The trace checks
  one compensation and the order of local releases. Effect closes the
  retired activation's resources with unit success. DerpL reports
  `ScopeExit.Abandoned` to that owner.
* `node libs/workflow/tests/sql_restart.mjs target/effect-reference/node_modules`
  starts a temporary PostgreSQL server on a private Unix socket. It closes
  an Effect 4.2.1 cluster runner after an activity commits and joins two
  calls on a fresh runner. The [Miri test](../tests/sql_restart.derp) stops
  a managed worker and races two new connections for the same execution
  before lease expiry. Both sides check that a changed amount during a live
  turn and after completion leaves the original input and result intact.
  They also check handler release, checkpoint reuse, a single replay,
  cleanup before publication and the final replies. A separate pair of
  executions returns 41 and 42 while the first waits for the second.
  The DerpL checks also hold a PostgreSQL row lock during dispatch,
  close a scope with two active leases and recover both checkpoints.
  During timer conversion, a second session holds the run row. The test
  waits for PostgreSQL to confirm the scheduling session is blocked, then
  acquires the pending activity row without waiting. After release it
  verifies that conversion and rearming kept the original deadline.
  The SQLite memory case checks worker failure and cancellation of the
  waiting client.
* `node tests/effect/workflow_live.mjs target/effect-reference/node_modules`
  compares the [scoped memory driver](../../../tests/effect/workflow_live.derp)
  in Miri with Effect 4.2.1. It checks interruption and replay during a
  blocking activity, independent timers, named deferred preemption, joined
  race cleanup, nested defects and driver-bound HTTP and RPC requests.
* `node tests/effect/workflow_boundaries.mjs target/effect-reference/node_modules`
  compares the [driver and schema tests](../tests/boundaries.derp) with
  Effect 4.2.1 using Miri. It checks pending registrations, SQL cause
  projection, replay through a custom driver, finalizer state, escaped
  exits, retry errors, race checkpoints and queue payload transformations.
* `node tests/effect/workflow_catalog.mjs target/effect-reference/node_modules --miri`
  compares the [catalog](../tests/catalog.derp) with Effect 4.2.1. It checks
  schema services, registration, compound exits, constructor defaults,
  execution identity, compensation and suspension. It also checks TypeScript
  service requirements and the DerpL restrictions on execution witnesses.
* `node tests/effect/workflow_policy.mjs target/effect-reference/node_modules`
  compares automatic timer replay, threshold inheritance, seeded schedule
  factory and step calls, retry metadata, predicate order and exhaustion.
* `node tests/effect/workflow_operations.mjs target/effect-reference/node_modules`
  compares concurrent operations, a suspended sibling, latch admission,
  failure recovery and a two-worker batch.
* `node tests/effect/workflow_attempt.mjs target/effect-reference/node_modules --miri`
  compares typed exits, interruption, suspension, abandonment and cleanup
  defects. The [attempt tests](../tests/attempt.derp) also pin the three
  persisted IDs and interrupt a running handler at startup.
* `node tests/effect/workflow_activity_state.mjs target/effect-reference/node_modules`
  compares activity counts on suspension, nested checkpoint replay, a
  fully cached batch and cancellation of a waiting operation.
* `node tests/effect/workflow_finalizers.mjs target/effect-reference/node_modules`
  compares the [local cleanup scenarios](../tests/finalizers.derp) with
  Effect 4.2.1 using Miri. It checks ordered cleanup defects, both
  interruption modes, activity replay, deferred state, retry context,
  child recovery and resuming an uncaptured defect.

* `node tests/effect/workflow_bindings.mjs target/effect-reference/node_modules`
  compares Effect 4.2.1 with Miri for annotation snapshots, raw and encoded
  activities, nested counts, deferred ownership, replay and generated HTTP
  and RPC handlers. It uses in-process clients on both sides.

* `bin/derp test libs/workflow --sanitize` and `bin/derp miri --test libs/workflow`
  exercise SQLite. Set `DERP_TEST_PG` to include a live PostgreSQL server.
* `bin/derp test tests/database/recovery.derp -I libs/testing --filter workflow_` uses independent native processes
  against a new SQLite file and a temporary PostgreSQL server. Put PostgreSQL
  binaries on PATH, for example with `export PATH="$PWD/target/pg/usr/bin:$PATH"`
  from the repository root. The test verifies
  nested timers, an independent result observer and callback delivery across
  five processes. It also checks exclusive ownership after the initial deadline, kills the worker during its
  second activity, then checks replay with the same attempt and idempotency
  key. It also tests remote interruption, early callbacks, the death of a
  sender before commit and delivery by a second sender after rollback.
  A second queue worker handles a typed failure while the first renews. A
  third worker recovers the first job after SIGKILL. A final process replays
  the success and runs the stored compensation after queue pruning.
* `bin/derp test tests/database/recovery.derp -I libs/testing --filter workflow_queue` runs only the queue
  lease, peer, crash, recovery and compensation checks on both SQL backends.
* `node tests/effect/workflow_workers.mjs target/effect-reference/node_modules`
  compares concurrency, delivery count, success, failure, defect and interrupt
  with Effect 4.2.1 using its SQL queue. Add `--miri` for the interpreter.
* `bin/derp test tests/database/recovery.derp -I libs/testing --filter workflow_cleanup` selects the linked
  refund test. A competing process waits through a full lease before
  SIGKILL. A replacement replays the refund and suspends for an audit.
  Two further processes deliver the callback and acknowledge the cleanup.
* `node tests/effect/workflow_cleanup.mjs target/effect-reference/node_modules`
  compares interrupted parent and child IDs, refund order and a paused
  child's domain error against Effect 4.2.1. The memory engine closes
  superseded attempt scopes with success. The comparison observes terminal
  cleanup. DerpL journals named actions once across replays. Use
  `--filter registered_cleanup` for direct native or Miri runs.
* `node tests/effect/workflow_lifetime.mjs target/effect-reference/node_modules`
  compares Effect 4.2.1 with Miri through the registered dispatcher. It
  checks zero-budget joins, read-only deferred lookups, timer suspension,
  explicit repair and graceful interruption of linked and detached work.
  SQLite closes and reopens before targeted recovery.
* `node tests/effect/workflow_turns.mjs target/effect-reference/node_modules --miri`
  compares Complete field transformations, optional suspension causes,
  child and activity failures, graceful and immediate interrupts, a cancelled
  driver turn, immediate retry predicates and recovery of saved failures
  after SQLite reopen. It uses the installed Effect 4.2.1 memory engine,
  custom engine, schemas and attempt conversion in one trace.
* `node tests/effect/workflow_encoded.mjs target/effect-reference/node_modules --miri`
  compares a custom Effect 4.2.1 engine with a DerpL transport. The trace
  includes the execution ID, result, activity calls, clock requests and early
  wake. SQLite additionally checks targeted turns, a deferred wake after
  reopen and separate checkpoints for two attempts.
* `node tests/effect/workflow_contract.mjs target/effect-reference/node_modules --miri`
  compares workflow and result identifiers, field order, captured services,
  per-turn overrides, schedule exhaustion, early completion, interruption
  and first-input replay. DerpL also checks schema snapshots after registry
  disposal, a full service context and recovery by name after SQLite reopen.
* `node tests/effect/workflow_definition.mjs target/effect-reference/node_modules --miri`
  compares constructor defaults, projected IDs, duplicate joins, mixed
  causes, suspension, resume and graceful interruption. Effect's memory
  engine holds typed values. The test applies its JSON schemas explicitly.
  The layer scenario compares parent and child IDs, service-dependent joins,
  interruption and replay. DerpL reopens SQLite for targeted recovery and
  verifies that detached work stays queued.
* `node tests/effect/workflow_deferred.mjs target/effect-reference/node_modules --miri`
  compares transformed and decoded exits, computation completion, cached
  races and a suspended failure across SQLite reopen.
* `node tests/effect/workflow_nested.mjs target/effect-reference/node_modules --miri`
  compares nested winners, activity cancellation and recovery of a losing
  child. SQLite also checks three renewable leases and a live child wake.
* `node tests/effect/workflow_sessions.mjs target/effect-reference/node_modules --miri`
  compares a parked race, replay of a nested checkpoint, cancellation of a
  blocking activity and the cached winner against Effect 4.2.1. SQLite
  reopens twice. Each arm creates the same session-local table. A separate
  run tests live preemption and cleanup after a caught storage error.
  Two more races publish a success and a failure from the producer arm
  while the other arm waits for that exact address.
* `node tests/effect/workflow_effects.mjs target/effect-reference/node_modules --miri`
  compares nested waits, an owned approval and timer winner, heterogeneous
  activity failures and replay of elected defects. The SQLite test also
  checks reopen, a child competing with a retry, managed short sleeps,
  enclosing watch retention and rejection of an oversized cause.
* `node tests/effect/workflow_race.mjs target/effect-reference/node_modules`
  checks token encoding, early failure causes, mixed and all-failed races,
  replay of the saved winner after a late callback, suppression of duplicate
  wakes, cancellation and joining of a losing activity.
  Add `--miri` for the interpreter. Two timers drive a parked race across
  an early resume and SQLite reopen. The comparison checks replay count,
  attempts, failure suspension and repair. Set `DERP_TEST_PG` for PostgreSQL.
* `node tests/effect/workflow_compound.mjs target/effect-reference/node_modules --miri`
  compares a two-defect activity across a deferred wake and a direct
  workflow failure containing an interrupt and duplicate errors. DerpL
  reopens SQLite and recovers with a registered worker. The same test
  checks finalizer visibility, reader capacity, lease expiry and rejection
  of a malformed second reason. Set `DERP_TEST_PG` to include PostgreSQL.
* `node tests/effect/workflow_retry_schedule.mjs target/effect-reference/node_modules --miri`
  compares per-attempt replay, seeded policy draws and timestamps, early
  resume, a deferred wake, failure suspension, immediate retries, graceful
  interruption and defect election. The SQLite side reopens between phases
  and simulates worker loss during a separate interrupt retry scenario.
* `node tests/effect/workflow_activity.mjs target/effect-reference/node_modules`
  compares activity entry counts, saved causes, callback results, retry
  exhaustion, interrupt filtering and safe interruption with Effect 4.2.1.
  Add `--miri` for the interpreter. Use
  `--filter suspendable_activity` for SQLite reopen and PostgreSQL replay.
  `--filter activity_ownership` covers lease takeover, nested timers, racing
  wakes, owned errors and compensation after a paused operation.
* `node tests/effect/workflow_registry.mjs target/effect-reference/node_modules`
  compares registered workflows and activities, execution IDs, replay,
  interruption and heterogeneous JSON exits. Changed inputs join parked
  and completed runs, including domain failures, defects and interrupts.
  The reference memory engine can replay a body on unsafe interruption
  and publish its immediate domain error. SQL revokes the lease and records
  interruption without replaying that body. A duplicate retains the outcome
  each engine published. The SQL test also rejects duplicate activity
  registrations, malformed inputs and corrupt saved defects.
  Add `--miri` for the interpreter.
* `node tests/effect/workflow_child.mjs target/effect-reference/node_modules`
  drives the upstream test clock, three nested workflows and linked versus
  detached executions. The DerpL test compares both callback addresses, IDs
  and results. Use `--filter child_recovery` and `--filter child_managed`
  for lease recovery, independent heartbeats and remote interruption.
* `node tests/effect/workflow_recovery.mjs target/effect-reference/node_modules`
  runs the actual Effect 4.2.1 SQL queue with both worker entry points.
  It compares duplicate offers, job IDs, tokens, handler inputs, terminal
  outcomes and compensation. Use `--filter queue_recovery` on the DerpL test
  commands for the same cases plus expiry, cancellation and dead letters.
  The first offer encounters a transient error. With `DERP_TEST_PG` the
  DerpL test uses a session-local PostgreSQL trigger to raise SQLSTATE 40001,
  then checks retry, exhaustion and the number of committed jobs.
  Add `--miri` for the interpreter.
* `node tests/effect/workflow.mjs target/effect-reference/node_modules` compares
  identifiers, timers, retry attempts, cleanup and interruption with Effect
  4.2.1. It compares early success and failure, conflicting duplicates, a
  same-name activity, per-attempt tokens and replay before and after submission.
  `request_interrupt` corresponds to `Workflow.interrupt`. The immediate
  case uses `WorkflowEngine.interruptUnsafe`. In this scenario Effect rebuilds
  the compensation during replay and invokes the same action twice. DerpL
  persists the named registration once. The test checks both traces and
  compares the result for an idempotent compensation.

* `node tests/effect/workflow_automatic.mjs target/effect-reference/node_modules --miri`
  compares two concurrent consumers with independent queue and journal
  stores. It checks trace propagation, service-backed payloads and replies,
  redelivery after an intentional encoder failure (Effect logs a warning),
  shutdown and recovery of a cancelled delivery. It also checks duplicate
  schedules before submission and after suspension, interrupt retry, a
  nested clock and automatic replay counts.

* `node tests/effect/workflow_runtime.mjs target/effect-reference/node_modules --miri`
  compares handler replacement, scoped releases and compensations, late
  failures during interruption, recovery after abandonment and escaping
  defects, cached and parked activities, deferred completion, linked
  children and clock wakes. Effect exposes abandonment through
  `Workflow.intoResult` on an instance marked abandoned.
