# PostgreSQL protocol 3.0

The `postgres` package exports the byte codec in [protocol.derp](protocol.derp).
It has no socket, TLS, session or authentication state. The caller supplies
opaque payloads. Treat buffers containing sensitive fields as sensitive data.

## Sending frames

`encode(FrontendMessage)` dispatches to the individual extended-query and
opaque response encoders. A successful result owns a `StrBuf`. Use
`as_slice()` during the write and dispose the buffer afterwards. Inputs are
borrowed. Each typed frame starts with its tag and a big-endian int32 size
that includes the four size bytes. Startup, SSL and cancel requests have no
tag. Decode the one-byte SSL reply separately with `decode_ssl_response`.

`StartupParameters` writes user, optional database, optional application
name and then the caller's ordered options. Use unique option names. An
absent value omits the option. The default encoding is UTF8 unless an
explicit client_encoding is present. C strings must contain valid UTF-8 and
no embedded NUL. Binary parameters and opaque data may contain zero bytes.

`encode_parse` and both Bind paths reject counts above 65535.
`encode_bind` accepts `BindParameter.Null` and `BindParameter.Bytes` and
requests binary results. For typed parameters construct a writer with
`make_bind_encoder::[PgParameter,PgCodecError](write_parameter,Some(is_text_format))`.
Its `encode(portal,statement,parameters,text_results)` borrows the parameter
slice. Uniform parameters use one format code, mixed parameters use one per
value. `BindError.Parameter` preserves the writer's error. Framing failures
return `BindError.Encode`.

A custom writer receives a mutable `ValueSink`. Write a SQL NULL with
`sql_null()` alone. An empty non-null parameter writes no bytes. Close each
`begin_length()` token with `end_length(token)` in innermost-first order.
The sink backfills signed 32-bit sizes and rejects unclosed or mismatched
tokens. A failed sink never publishes a partial frame.

## Reading frames

`make_parser(None)` uses the 16 MiB default maximum length. Pass
`Some(limit)` for a different maximum, measured from the first length byte.
The parser checks the signed length as soon as the header arrives, before
buffering a fragmented payload. Each decoded `BackendMessage` owns its
variable-length data independently of the parser and the input chunk.

* `push(chunk)` returns a linear vector of complete messages. A failure
  disposes the batch. Dispose a successful batch or consume its messages.
* `push_each(chunk,callback)` transfers each message to the callback
  immediately. The callback also borrows the mutable reader, so a
  RowDescription can change the reader before the next row in the same chunk.
  Earlier deliveries survive a later failure.
* In both cases an incomplete frame waits for the next chunk. A parse error
  or callback failure permanently fails that parser. Dispose the parser when
  finished, including after failure.

The default reader produces `RawField.Null` or `RawField.Bytes`. For typed
rows use `Parser::[A,E,C].new(reader,limit)`. The reader owns state C and
receives it by mutable borrow together with the field's bounded byte slice
or None and its zero-based column index. A successful read transfers A into
the row. The protocol releases already decoded fields if another field fails.
An installed `on_field_error` can handle `ParserError.Field` and skip that
row. Frame and UTF-8 errors remain terminal. The PgTypes field reader offers
`into_protocol()` for this interface.

The [comparison](../../tests/effect/pg_protocol.mjs) uses the installed
`@effect/sql-pg@4.2.1` exports and the focused [DerpL test](protocol_tests.derp).
Run it from the repository root with `node tests/effect/pg_protocol.mjs`.

Run `bin/derp miri --test libs/postgres --filter pg_codec_protocol_` for
the [pinned protocol cases](protocol_upstream_tests.derp). These use the
4.2.1 wire fixtures and exercise partial frames, parser failure, retained
messages and the 65535-parameter boundary without a running database.
