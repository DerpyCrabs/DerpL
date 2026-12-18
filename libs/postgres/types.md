# PostgreSQL binary values

The `postgres` package exports the codecs in [types.derp](types.derp).
Use an explicit `PgRegistry.new()` for an application or a client. Each
registry starts with the same 38 built-in OIDs and their array types.
Borrow a registry across calls and dispose it after its last use. Mutating
one registry leaves every other registry alone.

## Parameters and frames

`PgParameter` borrows a `PgValue` and carries its wire OID. Scalar values
use the existing `PgParam` variants. Use `PgParameter.boolean` for bool,
`object_id` for oid, and the PostgreSQL names for other constructors.
`PgParameter.scalar(oid, value)` also accepts regclass or a custom OID.
`PgParameter.null(oid)` works for every type, including arrays. For a
foreign object, pass the marker property key and its value to
`PgParameter.is_parameter`. Both must equal `PG_PARAMETER_TYPE_ID`.

```derp
fn numbers(types: PgRegistry) -> Result[StrBuf,PgCodecError] can(Alloc) {
    let kind = try types.array_type(PgOid.Int4.id());
    let items = [PgParameter.int4(7).value, PgValue.Scalar(PgParam.Null)];
    let p = kind.array(items[..]);
    return types.encode(p.value,p.oid);
}
```

`encode` returns owned binary payload bytes. `encode_parameter` additionally
preserves SQL NULL as `None`. Dispose each returned buffer. The array
constructor checks the element OID before borrowing the elements. It writes
zero dimensions for an empty array, and one dimension with lower bound one
otherwise. Nested values such as arrays of multiranges use their own codecs.

### Checked inputs

When the input comes from another provider, preserve its type until the
codec checks it. Pass these values to `types.encode(value,oid)` or put them
in a `PgParameter { oid,value }` for Bind.

* `PgValue.BigInt(digits)` borrows a signed decimal integer. The `int8` and
  `time` codecs check its exact value without rounding through a float.
  An ordinary text parameter cannot supply a bigint.
* `PgValue.Date(date)` takes a UTC `DateTime` for timestamp or timestamptz.
  Invalid calendar fields and dates outside ±8,640,000,000,000,000 Unix
  milliseconds fail. Numeric milliseconds still accept fractions and
  infinity. A bigint cannot supply milliseconds.
* `PgValue.Missing` marks an absent input. For JSON and JSONB, absent input
  fails both ordinary encoding and Bind. Use `PgParameter.null(oid)` for SQL
  NULL and JSON text `"null"` for a JSON null.
* For an untyped object, pass its complete list of own fields to
  `PgInterval.infer` as a borrowed slice of `PgObjectField { name, value }`.
  Include every extra key and exclude inherited properties. The three
  names `months`, `days` and `microseconds` must each occur once, in any
  order. A shape mismatch returns a type inference error before any
  value is converted. Use `PgValue.Interval` for scalar or array inference.
* For a known interval, `PgInterval.from_fields(months,days,microseconds)`
  checks the three selected `PgValue` inputs. Both paths check calendar
  units as i32 and elapsed microseconds as i64. A float cannot supply
  microseconds. The native projection completes these checks before Bind.
* `PgRange.from_fields([lower,upper],lower_inclusive,upper_inclusive,empty)`
  borrows two `PgParam` bounds and checks the presence of all three
  `Option[bool]` flags. An explicit false differs from a missing flag.
  For a multirange, the typed constructor borrows dense ranges. A projected
  `PgValue.Array` dispatches each slot through the registry's range codec,
  including missing slots and SQL NULL. The built-in range codec rejects
  both.

For [protocol](protocol.md) Bind frames, use
`make_bind_encoder::[PgParameter,PgCodecError](write_parameter,Some(is_text_format))`
with the built-ins. An OID of zero selects text in Bind. Supplying zero to
ordinary binary encoding requires a registered codec. A client with overrides
can call `types.write_parameter(inout sink,p)` from its writer. Discard a
failed frame. SQL NULL uses the sink's null marker, distinct from zero bytes.

## Results

`types.decode(bytes,oid,1)` accepts binary fields. The returned linear
`PgDecoded` owns its data and survives release of the source frame. Its
root index is zero. Use `datum(index)` to inspect the kind and
`child(index,position)` to traverse arrays, records, ranges and multiranges.
`scalar(index)` lends a `PgParam` and `range(index)` lends a `PgRange`
when both endpoints are representable as scalars. A missing child returns
`None`. An explicit NULL child yields `Some(PgParam.Null)`. Dispose the
tree after the last borrow. Anonymous records only support decoding.

* Timestamps use Unix milliseconds. On decode, truncate microseconds toward
  zero relative to 2000-01-01. Numeric infinities encode the PostgreSQL
  sentinels. Both sentinels and dates outside the JavaScript Date domain
  decode to `PgDatum.InvalidDate`. Inspect the child datum directly for
  such a range bound. Date strings preserve signed years and infinity.
* `time` uses microseconds since midnight. `timetz` accepts a signed offset
  or Z and displays offsets to the minute. `PgInterval` keeps months, days
  and signed microseconds separate.
* Numeric uses decimal text and base-10000 groups, preserving scale. The
  encoder rejects unrepresentable signed group counts and weights.
* Both `inet` and `cidr` reject padded IPv4 octets and invalid prefix lengths.
  Only `inet` accepts nonzero host bits outside the prefix. Encoding errors
  include the column type, quoted input and reason within the diagnostic limit.
* JSON and JSONB use validated JSON text through `JsonDoc`. The string
  `"null"` supplies a JSON null. Malformed JSON returns a codec error.
  JavaScript object conversion and property enumeration belong to the caller.
* Text must be valid UTF-8. Unknown OIDs additionally reject embedded NUL.
  `PgCodecError.message()` lends up to 512 diagnostic bytes. The field
  reader includes the name or index and available table information in
  unknown-type errors. Nested decoding rejects depths above 128.

## Registry and row reader

`register`, `encode`, `decode` and `unregister` accept integer keys whose
types fit in `i64`, including `u32`. Keys `-1` and `4294967295` select
independent codecs. Parameters, column metadata and array OIDs use `u32`.
An array payload includes the element OID, so registering an array for a
key outside `0..=4294967295` fails before changing the registry.

`register(oid,codec,options)` overrides a built-in or adds a new type.
Set `PgRegisterOptions.array_oid` to install its array codec as well.
`unregister` removes the override and its custom array mapping, exposing
any built-in again. A codec's `encode` returns an owned buffer and `decode`
copies exactly one scalar with `out.push`. Optional `write` and `read`
hooks receive the sink and bounded field region respectively. They are
used during Bind and row processing, including nested values. Without
hooks the registry uses the ordinary callbacks. Errors propagate through
the surrounding frame or row.

`make_field_reader(columns)` checks every format and snapshots the registry
and column metadata. Rebuild the reader to see later codec registrations.
`read(bytes,offset,size,column)` treats negative sizes as SQL NULL. Transfer
the reader into a protocol parser with `(move reader).into_protocol()`.
For a new RowDescription, clear the reader state and call `describe` for
each field in order before decoding the next DataRow. Dispose the parser
to release its reader and dispose each returned message independently.

Run `node tests/effect/pg_types.mjs` from the repository root to compare
the [consumer](types_tests.derp) with the installed
[`@effect/sql-pg@4.2.1` exports](../../tests/effect/pg_types.mjs).

Run `bin/derp test libs/postgres --filter pg_codec_types_ --sanitize` for the
[pinned type cases](types_upstream_tests.derp), including PostgreSQL 16 row
captures, [registry overrides](../../tests/effect/upstream/pg-codecs.json)
and [interval inference](../../tests/effect/upstream/pg-sessions.json).
