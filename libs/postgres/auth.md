# PostgreSQL authentication payloads

The `postgres` package exports detached MD5 and SCRAM-SHA-256 operations for
clients driving [wire framing](protocol.md) themselves. They make no network
calls. [Physical sessions](connection.md) continue to use libpq for startup.
The package links OpenSSL libcrypto. A disabled digest or a provider failure
returns `PgAuthError.Provider`.

## SCRAM-SHA-256

1. Call `scram_init(password, nonce)` with UTF-8 bytes and a fresh random
   nonce. The nonce must be nonempty printable ASCII without spaces or
   commas. Send the returned `ScramFirst.response()` with the mechanism
   from `PgAuth.ScramSha256.mechanism()`. The state owns the password and
   initial response. It exposes the client nonce and bare first message.
2. Create a `ScramSaltedPassword.new()` cache per password. Call
   `scram_continue(move first, challenge, inout cache)` with the exact
   server-first payload. Send the returned `ScramFinal` payload through
   `with_response`. The client checks UTF-8, attribute syntax and uniqueness,
   nonce extension, base64 salt and decimal iterations from 1 to 1,000,000
   before deriving a key. PBKDF2 runs synchronously.
3. Call `scram_finish(move last, challenge)` with the server-final payload.
   A server error takes precedence over a verifier. Require success before
   proceeding. Verification compares all 32 signature bytes with OpenSSL
   `CRYPTO_memcmp`.

Each transition consumes its input state even on error. Dispose an abandoned
state explicitly. `ScramState.First` and `ScramState.Final` can hold either
phase between messages. Each phase exposes its own `tag()`.

The cache starts with zero iterations. A hit requires identical salt text
and iteration count. The caller must dispose the cache when changing
passwords, since lookup does not check the password. Replacing or disposing
the cache clears its derived bytes. Use `salt()` and `iterations()` for
metadata. Treat `with_bytes`, `with_password`, `with_response` and
`with_server_signature` as sensitive scoped access. Never log the borrowed
bytes. The caller owns any input buffers and copies made for framing.

As in Effect 4.2.1, the detached exchange uses UTF-8 without SASLprep and
does not implement SCRAM-SHA-256-PLUS or channel binding. Error messages
omit peer-controlled text and invalid MD5 salt lengths.

## Legacy MD5

For an MD5 challenge, call `md5_password(user, password, salt)` with exactly
four binary salt bytes. Use `PgAuthBytes.with_bytes` to frame the 35-byte
response as a password message. Dispose the owner to clear its storage.

## Offline comparison

Run `node tests/effect/pg_auth.mjs` with the installed SQL PG 4.2.1 package
and a Node release supporting synchronous module hooks and type stripping.
The comparison executes its JavaScript and TypeScript against synthetic
inputs and compares the results with one native DerpL test. Miri lacks the
required OpenSSL calls. Sensitive outputs are compared by fingerprint.
